/**
 * The generated validators (`src/generated/`, Ajv standalone code, no `new Function` at run time) against Ajv's own
 * `compile` of the same schemas, with the options the library used before it precompiled. For a corpus of valid
 * documents and, for each, every mutation below (a field removed, retyped, emptied, out of range, extra, repeated), the
 * verdict and the full error list (path, keyword, params, message, schemaPath, in order) must be identical. The old
 * compile path lives here only: it is the oracle, not shipped.
 *
 * The committed generated files must also be what `schema/validators-build.ts` writes.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import menuSchema from "../schema/catalog/menu.v1.json";
import policySchema from "../schema/catalog/policy.v1.json";
import { validateMenu } from "../src/billing/menu.js";
import { DEFAULT_POLICY } from "../src/billing/policy.js";
import {
	envelope as generatedEnvelope,
	payloadValidators as generatedPayloads,
} from "../src/generated/ledger.validator.js";
import { menu as generatedMenu } from "../src/generated/menu.validator.js";
import { policy as generatedPolicy } from "../src/generated/policy.validator.js";
import {
	receiptV1 as generatedReceiptV1,
	receiptV2 as generatedReceiptV2,
	seal as generatedSeal,
} from "../src/generated/shape.validator.js";
import { receiptOf, receiptOfV2, signReceipt } from "../src/ledger/receipt.js";
import {
	envelopeSchema,
	payloadSchemas,
	receiptSchema,
	receiptV2Schema,
	sealSchema,
} from "../src/ledger/schemas.js";
import { sealOf, signSeal } from "../src/ledger/seal.js";
import { validateEvent } from "../src/ledger/validate.js";
import type { AtmEvent } from "../src/types.js";
import { testSigner } from "./signing-keys.js";

const here = import.meta.dir;
const fixtures = join(here, "../fixtures");

// ---- the oracle: what the library compiled at run time before -----------------------------------------------------

/** The ledger's formats, as `src/ledger/validate.ts` registered them before it precompiled. */
const oldLedgerAjv = () => {
	const dateTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
	const date = /^\d{4}-\d{2}-\d{2}$/;
	const ajv = new Ajv2020({ allErrors: true, strict: false });
	ajv.addFormat(
		"date-time",
		(s) => dateTime.test(s) && !Number.isNaN(Date.parse(s)),
	);
	ajv.addFormat(
		"date",
		(s) =>
			date.test(s) &&
			!Number.isNaN(Date.parse(`${s}T00:00:00Z`)) &&
			new Date(`${s}T00:00:00Z`).toISOString().startsWith(s),
	);
	ajv.addFormat("decimal", /^-?\d+(\.\d+)?$/);
	return ajv;
};
const ledgerAjv = oldLedgerAjv();

type Check = ((value: unknown) => boolean) & { errors?: unknown };
type Pair = { name: string; old: ValidateFunction; now: Check };

const allErrors = { allErrors: true, strict: false } as const;
const pair = (name: string, old: ValidateFunction, now: unknown): Pair => ({
	name,
	old,
	now: now as Check,
});

const PAIRS = {
	menu: pair("menu", new Ajv2020(allErrors).compile(menuSchema), generatedMenu),
	policy: pair(
		"policy",
		new Ajv2020(allErrors).compile(policySchema),
		generatedPolicy,
	),
	receiptV1: pair(
		"receipt v1",
		new Ajv2020({ strict: false }).compile(receiptSchema),
		generatedReceiptV1,
	),
	receiptV2: pair(
		"receipt v2",
		new Ajv2020({ strict: false }).compile(receiptV2Schema),
		generatedReceiptV2,
	),
	seal: pair(
		"seal",
		new Ajv2020({ strict: false }).compile(sealSchema),
		generatedSeal,
	),
	envelope: pair(
		"envelope",
		ledgerAjv.compile(envelopeSchema),
		generatedEnvelope,
	),
};
const payloadPairs = Object.fromEntries(
	Object.entries(payloadSchemas).map(([type, schema]) => [
		type,
		pair(
			`payload ${type}`,
			ledgerAjv.compile(schema),
			(generatedPayloads as Record<string, unknown>)[type],
		),
	]),
);

// ---- mutations ---------------------------------------------------------------------------------------------------

const clone = <T>(value: T): T => structuredClone(value);
type Path = (string | number)[];

const pathsOf = (value: unknown, prefix: Path = []): Path[] => {
	const own: Path[] = [prefix];
	if (Array.isArray(value))
		value.forEach((item, index) => {
			own.push(...pathsOf(item, [...prefix, index]));
		});
	else if (typeof value === "object" && value !== null)
		for (const [key, item] of Object.entries(value))
			own.push(...pathsOf(item, [...prefix, key]));
	return own;
};

const getAt = (root: unknown, path: Path): unknown =>
	path.reduce<unknown>(
		(node, key) => (node as Record<string | number, unknown>)[key],
		root,
	);

const REPLACEMENTS: unknown[] = [
	null,
	0,
	-1,
	1,
	1.5,
	0.07,
	1e21,
	Number.MAX_SAFE_INTEGER + 2,
	"",
	" ",
	"x",
	"USD",
	"usd",
	"2026-02-30",
	"2026-02-28",
	"2026-02-28T25:00:00Z",
	"2026-02-28T10:00:00Z",
	"2026-02-28T10:00:00.123456789Z",
	"-12.50",
	"1e5",
	"x".repeat(300),
	"é".repeat(70),
	"😀".repeat(40),
	true,
	false,
	[],
	{},
	[1],
	{ a: 1 },
];

/** Every single-step mutation of `seed`: each path deleted, replaced by each value above, extended, or repeated. */
export function* mutantsOf(seed: unknown): Generator<unknown> {
	for (const path of pathsOf(seed)) {
		if (path.length === 0) {
			for (const replacement of REPLACEMENTS) yield replacement;
			yield undefined;
			continue;
		}
		const parentPath = path.slice(0, -1);
		const key = path.at(-1) as string | number;
		const apply = (
			edit: (parent: Record<string | number, unknown>) => void,
		) => {
			const copy = clone(seed);
			edit(getAt(copy, parentPath) as Record<string | number, unknown>);
			return copy;
		};
		yield apply((parent) => {
			if (Array.isArray(parent)) parent.splice(key as number, 1);
			else delete parent[key];
		});
		for (const replacement of REPLACEMENTS)
			yield apply((parent) => {
				parent[key] = clone(replacement);
			});
		const here = getAt(seed, path);
		if (Array.isArray(here)) {
			yield apply((parent) => {
				parent[key] = [...(here as unknown[]), ...(here as unknown[])];
			});
			yield apply((parent) => {
				parent[key] = [
					...(here as unknown[]),
					...(here as unknown[]),
					...(here as unknown[]),
					...(here as unknown[]),
					...(here as unknown[]),
					...(here as unknown[]),
					...(here as unknown[]),
				];
			});
		}
		if (typeof here === "object" && here !== null && !Array.isArray(here))
			yield apply((parent) => {
				parent[key] = { ...(here as object), extra_key: 1 };
			});
		if (typeof here === "string")
			yield apply((parent) => {
				parent[key] = `${here} `;
			});
		if (typeof here === "number")
			yield apply((parent) => {
				parent[key] = here + 1;
			});
	}
}

// ---- corpus ------------------------------------------------------------------------------------------------------

const readJson = (path: string): unknown =>
	JSON.parse(readFileSync(path, "utf8"));

const filesUnder = (dir: string): string[] =>
	readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		return statSync(path).isDirectory() ? filesUnder(path) : [path];
	});

const readEventLines = (file: string): AtmEvent[] =>
	readFileSync(file, "utf8")
		.split("\n")
		.filter((line) => line.trim() !== "")
		.map((line) => JSON.parse(line) as AtmEvent)
		.filter((event) => typeof event.event_type === "string");

const PER_TYPE = 3;
/** A few real events of every type the fixtures hold, the first ones by file order. */
const eventSeeds = (): AtmEvent[] => {
	const byType = new Map<string, AtmEvent[]>();
	for (const file of filesUnder(fixtures)
		.filter((f) => f.endsWith(".jsonl") && !f.includes("/scenarios/"))
		.sort()) {
		for (const event of readEventLines(file)) {
			const list = byType.get(event.event_type) ?? [];
			if (list.length < PER_TYPE) list.push(event);
			byType.set(event.event_type, list);
		}
	}
	return [...byType.values()].flat();
};

const MENU_SEEDS: unknown[] = [
	...filesUnder(join(fixtures, "billing/menu"))
		.filter((f) => f.endsWith(".json"))
		.sort()
		.map(readJson),
];
/** buzz-school's real menu (a private repo), when its path is given: `B4UNI_MENU_PATH=.../docs/design/b4uni-menu.json`. */
const REAL_MENU = process.env.B4UNI_MENU_PATH;
if (REAL_MENU && existsSync(REAL_MENU)) MENU_SEEDS.push(readJson(REAL_MENU));

const POLICY_SEEDS: unknown[] = [
	{},
	DEFAULT_POLICY,
	{ revenueShare: { percent: 12.5 } },
	{ memberCode: null, noShow: "refund", giftSessionMonths: 3 },
	{ upgradeGrant: "full", deductionOrder: "expiry", lowCreditThreshold: 5 },
];

const events = eventSeeds();
const signedReceipts = events.flatMap((event) => {
	const v1 = receiptOf(event);
	const v2 = receiptOfV2(event, "2026-11-02T09:00:00Z");
	return [v1, v2].flatMap((receipt) =>
		receipt ? [signReceipt(receipt, testSigner)] : [],
	);
});
const seals = (() => {
	const first = sealOf({
		school: events[0]?.school ?? "sch",
		month: "2026-10",
		events: events.slice(0, 4),
		sealedAt: "2026-11-01T00:00:00Z",
		previous: null,
	});
	const signed = signSeal(first, testSigner);
	return [
		signed,
		signSeal(
			sealOf({
				school: first.school,
				month: "2026-11",
				events: events.slice(4, 9),
				sealedAt: "2026-12-01T00:00:00Z",
				previous: signed,
			}),
			testSigner,
		),
	];
})();

const EXTRA_PAYLOADS: Record<string, unknown> = {
	"catalog.published": {
		plans: ["tier_a"],
		menu: { currency: "usd" },
		version: 3,
	},
	"mrr.changed": {
		subscription: "sub_1",
		from: "invoice",
		invoice: "in_1",
		before: 0,
		after: 1000,
		items: [
			{
				price: "price_1",
				interval: "month",
				months: 1,
				quantity: 1,
				amount: 1000,
				discount: 0,
				cents: 1000,
			},
		],
		ended: false,
	},
	"money.skipped": {
		id: "in_1",
		kind: "invoice",
		reason: "non_usd",
		currency: "eur",
		amount: 500,
	},
	"policy.published": { policy: { v: 1 }, version: "7" },
	"referral.qualified": { referral: "ref_1" },
	"referral.rewarded": {
		referral: "ref_1",
		reward_event: "01HZZZZZZZZZZZZZZZZZZZZZZZ",
	},
	"share.accrued": {
		payment_id: "in_1",
		kind: "invoice",
		collected: 10000,
		percent: 2.5,
		share: 250,
	},
	"share.charged": { organization: "org_1", month: "2026-10", amount: 250 },
	"share.reversed": {
		payment_id: "in_1",
		refunded_total: 5000,
		share_before: 250,
		share_after: 125,
		reversed: 125,
	},
	"share.settled": {
		amount: 250,
		month: "2026-10",
		organization: "org_1",
		reference: "wire-1",
	},
};
const allPayloads: Record<string, unknown> = {
	...EXTRA_PAYLOADS,
	...Object.fromEntries(
		events.map((event) => [event.event_type, event.payload]),
	),
};

let corpusSize = 0;
type Counts = { seeds: number; cases: number; valid: number };
const report: Record<string, Counts> = {};
const countsFor = (name: string): Counts => {
	const found = report[name] ?? { seeds: 0, cases: 0, valid: 0 };
	report[name] = found;
	return found;
};

const compare = (name: string, checks: Pair, seed: unknown) => {
	const counts = countsFor(name);
	counts.seeds++;
	const run = (value: unknown) => {
		const label = JSON.stringify(value)?.slice(0, 200);
		const expectedOk = checks.old(value);
		const expectedErrors = JSON.parse(
			JSON.stringify(checks.old.errors ?? null),
		);
		const actualOk = checks.now(value);
		const actualErrors = JSON.parse(JSON.stringify(checks.now.errors ?? null));
		counts.cases++;
		corpusSize++;
		if (expectedOk) counts.valid++;
		if (actualOk !== expectedOk)
			throw new Error(`${checks.name} verdict differs on ${label}`);
		if (JSON.stringify(actualErrors) !== JSON.stringify(expectedErrors))
			throw new Error(
				`${checks.name} errors differ on ${label}\nold ${JSON.stringify(expectedErrors)}\nnew ${JSON.stringify(actualErrors)}`,
			);
	};
	run(seed);
	for (const mutant of mutantsOf(seed)) run(mutant);
};

afterAll(() => {
	console.log(
		`validator parity corpus: ${corpusSize} documents compared in ${Object.keys(report).length} groups`,
	);
});

describe("generated validators match Ajv's own compile", () => {
	test("menu: the fixtures' menus and the real B4 Uni menu stay valid and their mutants agree", () => {
		expect(MENU_SEEDS.length).toBeGreaterThanOrEqual(7);
		for (const seed of MENU_SEEDS) {
			expect(PAIRS.menu.old(seed)).toBe(true);
			compare("menu", PAIRS.menu, seed);
		}
	});

	test("policy", () => {
		for (const seed of POLICY_SEEDS) compare("policy", PAIRS.policy, seed);
	});

	test("receipts and seals", () => {
		expect(signedReceipts.length).toBeGreaterThan(0);
		for (const signed of signedReceipts) {
			const version = (signed.receipt as { v: number }).v;
			compare(
				version === 2 ? "receipt v2" : "receipt v1",
				version === 2 ? PAIRS.receiptV2 : PAIRS.receiptV1,
				signed,
			);
			// each form against the other's schema too: the refusals must agree
			compare(
				version === 2 ? "receipt v1 (given v2)" : "receipt v2 (given v1)",
				version === 2 ? PAIRS.receiptV1 : PAIRS.receiptV2,
				signed,
			);
		}
		for (const signed of seals) compare("seal", PAIRS.seal, signed);
	});

	test("ledger: envelope and every payload type", () => {
		expect(new Set(events.map((e) => e.event_type)).size).toBeGreaterThan(10);
		for (const event of events) {
			compare("envelope", PAIRS.envelope, event);
			const pairOfType = payloadPairs[event.event_type];
			if (pairOfType)
				compare(`payload ${event.event_type}`, pairOfType, event.payload);
		}
		// Payload types the fixtures hold no event of: hand-written valid payloads, each checked valid first.
		for (const [type, payload] of Object.entries(EXTRA_PAYLOADS)) {
			const checks = payloadPairs[type] as Pair;
			expect(checks.old(payload), type).toBe(true);
			compare(`payload ${type}`, checks, payload);
		}
		// Each payload against its neighbours' schemas too: the refusals must agree there as well.
		const types = Object.keys(payloadPairs);
		for (const [type, payload] of Object.entries(allPayloads)) {
			const next =
				payloadPairs[types[(types.indexOf(type) + 1) % types.length] as string];
			compare("cross payload", next as Pair, payload);
		}
	});

	test("every payload type was compared on its own schema", () => {
		const compared = Object.keys(report).filter(
			(name) => name.startsWith("payload ") && name !== "payload cross",
		).length;
		expect(compared).toBeGreaterThanOrEqual(Object.keys(payloadSchemas).length);
	});

	test("every payload schema is compiled", () => {
		expect(Object.keys(generatedPayloads).sort()).toEqual(
			Object.keys(payloadSchemas).sort(),
		);
	});
});

describe("through the public functions", () => {
	test("the real B4 Uni menu passes validateMenu unchanged", () => {
		for (const seed of MENU_SEEDS) {
			const result = validateMenu(seed);
			expect(result.ok, JSON.stringify(result)).toBe(true);
		}
	});

	test("every fixture event validates", () => {
		for (const event of events)
			expect(validateEvent(event).errors, event.id).toEqual([]);
	});
});

describe("committed generated files", () => {
	test("are what schema/validators-build.ts writes", () => {
		const run = Bun.spawnSync(
			["bun", join(here, "../schema/validators-build.ts"), "--check"],
			{ stdout: "pipe", stderr: "pipe" },
		);
		expect(run.stderr.toString()).toBe("");
		expect(run.exitCode).toBe(0);
	});
});
