#!/usr/bin/env bun
/**
 * Regenerates `src/generated/*.validator.ts`: Ajv standalone code for every schema the library validates at run time.
 * Ajv's `compile` builds its validator with `new Function`, which a Cloudflare Worker refuses once it is serving a
 * request (EvalError: Code generation from strings disallowed for this context). Compiling here, at build time, leaves
 * plain functions the bundle imports, so nothing compiles at run time and no Ajv core is bundled.
 *
 * Each group keeps the options its old `compile` call used, so a validator accepts and refuses exactly what it did.
 * `tests/validators-parity.test.ts` holds the generated code to that against Ajv's own `compile`, and fails if the
 * committed files are not what this script writes.
 *
 * Usage: bun schema/validators-build.ts [--check]   (`--check` writes nothing and exits 1 when a file is out of date)
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { _ } from "ajv/dist/compile/codegen/index.js";
import standaloneCode from "ajv/dist/standalone/index.js";
import {
	envelopeSchema,
	payloadSchemas,
	receiptSchema,
	receiptV2Schema,
	sealSchema,
} from "../src/ledger/schemas.js";
import menuSchema from "./catalog/menu.v1.json";
import policySchema from "./catalog/policy.v1.json";

type Group = {
	/** File name under `src/generated/`. */
	file: string;
	/** Export name -> schema, in the order they are exported. */
	schemas: Record<string, Record<string, unknown>>;
	/** The options the group's old `compile` call used. */
	options: { allErrors?: boolean; strict: false };
	/** Source lines put after the generated code's runtime imports (the ledger's custom formats). */
	header?: string[];
	/** An extra export mapping each key with this prefix (minus the prefix) to its validator, for lookups by name. */
	/** An SPDX line for the file's first line: the receipt and seal verifier's shape check is Apache-2.0 (AGENTS.md). */
	spdx?: string;
	mapPrefix?: { prefix: string; exportAs: string };
};

export const GROUPS: Group[] = [
	{
		file: "menu.validator.ts",
		schemas: { menu: menuSchema },
		options: { allErrors: true, strict: false },
	},
	{
		file: "policy.validator.ts",
		schemas: { policy: policySchema },
		options: { allErrors: true, strict: false },
	},
	{
		file: "shape.validator.ts",
		spdx: "Apache-2.0",
		schemas: {
			receiptV1: receiptSchema,
			receiptV2: receiptV2Schema,
			seal: sealSchema,
		},
		options: { strict: false },
	},
	{
		file: "ledger.validator.ts",
		schemas: {
			envelope: envelopeSchema,
			...Object.fromEntries(
				Object.entries(payloadSchemas).map(([type, schema]) => [
					`payload:${type}`,
					schema,
				]),
			),
		},
		options: { allErrors: true, strict: false },
		mapPrefix: { prefix: "payload:", exportAs: "payloadValidators" },
		header: [`import { ledgerFormats } from "../ledger/formats.js";`],
	},
];

/** Export names must be identifiers; the payload ones are keyed by event type, so those are mangled. */
export const exportName = (key: string): string =>
	key.replace(/^payload:/, "payload_").replace(/[^A-Za-z0-9_$]/g, "_");

/** Ajv's `esm` output still reaches its runtime helpers with `require`; hoist each to an import. */
const REQUIRE = /const (\w+) = require\("([^"]+)"\)(?:\.default)?;/g;

const generate = (group: Group): string => {
	const ajv = new Ajv2020({
		...group.options,
		code: {
			source: true,
			esm: true,
			...(group.header ? { formats: _`ledgerFormats` } : {}),
		},
	});
	if (group.header) {
		// Registered so the compiler knows the names; the generated code reads the real ones from ../ledger/formats.js.
		for (const name of ["date-time", "date", "decimal"])
			ajv.addFormat(name, { validate: () => true });
	}
	const refs: Record<string, string> = {};
	for (const [key, schema] of Object.entries(group.schemas)) {
		ajv.addSchema(schema, key);
		refs[exportName(key)] = key;
	}
	const raw = standaloneCode(ajv, refs);
	const imports: string[] = [];
	const body = raw.replace(REQUIRE, (_all, name: string, specifier: string) => {
		// `import x from` of a CommonJS module gives the function in Bun's source and the whole `exports` object in a
		// bundle, depending on the interop; `callable` takes either, so the bundle runs wherever the source does.
		imports.push(
			`import * as ${name}_module from "${specifier}.js";\nconst ${name} = callable(${name}_module);`,
		);
		return "";
	});
	const map = group.mapPrefix;
	const mapped = map
		? [
				`export const ${map.exportAs} = {`,
				...Object.keys(group.schemas)
					.filter((key) => key.startsWith(map.prefix))
					.map(
						(key) =>
							`\t${JSON.stringify(key.slice(map.prefix.length))}: ${exportName(key)},`,
					),
				"};",
			]
		: [];
	const callable = [
		"/** The function inside an `import * as` of a CommonJS module, however many `default`s the interop wrapped it in. */",
		"function callable(module) {",
		"\tlet found = module;",
		'\twhile (typeof found !== "function") found = found.default;',
		"\treturn found;",
		"};",
	];
	return [
		...(group.spdx ? [`// SPDX-License-Identifier: ${group.spdx}`] : []),
		"// Generated by `bun schema/validators-build.ts`. Do not edit. Ajv standalone code: no `new Function` at run time.",
		"// @ts-nocheck",
		...imports,
		...(group.header ?? []),
		...(imports.length > 0 ? callable : []),
		body,
		...mapped,
		"",
	].join("\n");
};

const here = import.meta.dir;
const outDir = join(here, "../src/generated");

if (import.meta.main) {
	const check = process.argv.includes("--check");
	if (!check) mkdirSync(outDir, { recursive: true });
	let stale = false;
	for (const group of GROUPS) {
		const path = join(outDir, group.file);
		const text = generate(group);
		if (check) {
			if (!existsSync(path) || readFileSync(path, "utf8") !== text) {
				console.error(
					`${group.file} is out of date: run bun schema/validators-build.ts`,
				);
				stale = true;
			}
			continue;
		}
		writeFileSync(path, text);
		console.log(`wrote src/generated/${group.file}`);
	}
	if (stale) process.exit(1);
}
