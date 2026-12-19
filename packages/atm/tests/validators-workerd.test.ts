/**
 * Runs the SHIPPED `dist/index.js` in workerd (Miniflare) and calls the validating functions at REQUEST time, which is
 * where a Cloudflare Worker refuses code generation (`EvalError: Code generation from strings disallowed for this
 * context`): `validateMenu`, `resolvePolicy`, `validateEvent`, `verifyReceipt` and `verifySeals`. Ajv's `compile` built
 * its validators with `new Function`, so these threw there until the validators were precompiled (src/generated/).
 * Every answer must also equal the one the same function gives here, under Bun. With `TFD_DIST` set (the release script
 * does) it tests that directory instead of building one.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Miniflare } from "miniflare";
import { validateMenu } from "../src/billing/menu.js";
import { resolvePolicy } from "../src/billing/policy.js";
import { readEnvironmentVariable } from "../src/environment.js";
import { readEvents } from "../src/ledger/files.js";
import {
	receiptOf,
	signReceipt,
	verifyReceipt,
} from "../src/ledger/receipt.js";
import { sealOf, signSeal, verifySeals } from "../src/ledger/seal.js";
import { validateEvent } from "../src/ledger/validate.js";
import { testKeys, testSigner } from "./signing-keys.js";
import { workerOptions } from "./worker-fixture/miniflare.js";

const DIST_MODULE = "tfd-index.js";
const REAL_MENU =
	process.env.B4UNI_MENU_PATH ??
	"/Users/jmac/repos/buzz-school/docs/design/b4uni-menu.json";
const FIXTURE_MENU = join(
	import.meta.dir,
	"../fixtures/billing/menu/b4uni-merchant.json",
);

/** Every call is made inside `fetch`, never at module top level, and reports a throw instead of failing the request. */
const CONSUMER = `
import { validateMenu, resolvePolicy, validateEvent, verifyReceipt, verifySeals } from "./${DIST_MODULE}";

const attempt = (fn) => {
	try {
		return { returned: fn() };
	} catch (error) {
		return { threw: (error && error.name ? error.name + ": " : "") + (error && error.message ? error.message : String(error)) };
	}
};

export default {
	async fetch(request) {
		const input = await request.json();
		const out = {
			validateMenu: attempt(() => validateMenu(input.menu)),
			validateMenuInvalid: attempt(() => validateMenu(input.badMenu)),
			resolvePolicy: attempt(() => resolvePolicy(input.policy)),
			resolvePolicyInvalid: attempt(() => resolvePolicy(input.badPolicy)),
			validateEvent: attempt(() => validateEvent(input.event)),
			validateEventInvalid: attempt(() => validateEvent(input.badEvent)),
			verifyReceipt: attempt(() => verifyReceipt(input.receipt, input.keys)),
			verifySeals: attempt(() => verifySeals(input.seals, input.events, input.keys)),
		};
		return new Response(JSON.stringify(out), { headers: { "content-type": "application/json" } });
	},
};
`;

const menu = JSON.parse(
	readFileSync(existsSync(REAL_MENU) ? REAL_MENU : FIXTURE_MENU, "utf8"),
);
const badMenu = { ...menu, currency: "US", extra: true };
const policy = { revenueShare: { percent: 12.5 }, giftSessionMonths: 3 };
const badPolicy = { upgradeGrnt: "full", giftSessionMonths: "six" };

let input: Record<string, unknown>;
let miniflare: Miniflare;
let distIndex: string;
beforeAll(async () => {
	const { events } = await readEvents(
		join(import.meta.dir, "../fixtures/vibes-year"),
		"sch_vol",
	);
	const event = events.find((e) => receiptOf(e) !== null) ?? events[0];
	const receipt = signReceipt(receiptOf(event) as never, testSigner);
	const seals = [
		signSeal(
			sealOf({
				school: event.school,
				month: event.event_time.slice(0, 7),
				events: events.filter((e) =>
					e.event_time.startsWith(event.event_time.slice(0, 7)),
				),
				sealedAt: "2027-02-01T00:00:00Z",
				previous: null,
			}),
			testSigner,
		),
	];
	input = {
		menu,
		badMenu,
		policy,
		badPolicy,
		event,
		badEvent: { ...event, id: "nope", payload: { extra: 1 } },
		receipt,
		seals,
		events,
		keys: testKeys,
	};
	const dist = join(
		await mkdtemp(join(tmpdir(), "tfd-validators-workerd-")),
		"dist",
	);
	const builtDist = readEnvironmentVariable(process.env, "TFD_DIST");
	if (builtDist) {
		cpSync(builtDist, dist, { recursive: true });
	} else {
		const build = Bun.spawnSync([
			"bun",
			join(import.meta.dir, "../build.ts"),
			dist,
		]);
		if (build.exitCode !== 0) throw new Error(build.stderr.toString());
	}
	distIndex = await readFile(join(dist, "index.js"), "utf8");
	miniflare = new Miniflare(
		workerOptions(
			[
				{ type: "ESModule", path: "worker.js", contents: CONSUMER },
				{ type: "ESModule", path: DIST_MODULE, contents: distIndex },
			],
			["nodejs_compat"],
		),
	);
}, 180_000);
afterAll(async () => {
	await miniflare.dispose();
});

describe("the built dist/index.js in workerd, at request time", () => {
	test("validateMenu, resolvePolicy, validateEvent, verifyReceipt and verifySeals return, and agree with Bun", async () => {
		const response = await miniflare.dispatchFetch("http://worker.test/", {
			method: "POST",
			body: JSON.stringify(input),
		});
		const got = (await response.json()) as Record<
			string,
			{ returned?: unknown; threw?: string }
		>;
		console.log(`workerd answers: ${JSON.stringify(got).slice(0, 1500)}`);
		const threw = Object.entries(got)
			.filter(([, result]) => result.threw !== undefined)
			.map(([name, result]) => `${name}: ${result.threw}`);
		const bun = JSON.parse(
			JSON.stringify({
				validateMenu: validateMenu(menu),
				validateMenuInvalid: validateMenu(badMenu),
				resolvePolicy: resolvePolicy(policy),
				resolvePolicyInvalid: (() => {
					try {
						return resolvePolicy(badPolicy);
					} catch {
						return null;
					}
				})(),
				validateEvent: validateEvent((input as { event: unknown }).event),
				validateEventInvalid: validateEvent(
					(input as { badEvent: unknown }).badEvent,
				),
				verifyReceipt: verifyReceipt(
					(input as { receipt: never }).receipt,
					testKeys,
				),
				verifySeals: verifySeals(
					(input as { seals: never }).seals,
					(input as { events: never }).events,
					testKeys,
				),
			}),
		);
		// resolvePolicy(badPolicy) throws by design: workerd must throw the same message, not an EvalError.
		const expectedThrow = (() => {
			try {
				resolvePolicy(badPolicy);
				return "";
			} catch (error) {
				return (error as Error).message;
			}
		})();
		expect(
			threw.filter((line) => !line.startsWith("resolvePolicyInvalid:")),
		).toEqual([]);
		expect(got.resolvePolicyInvalid?.threw).toContain(expectedThrow);
		expect(got.resolvePolicyInvalid?.threw).not.toContain("EvalError");
		for (const name of Object.keys(bun)) {
			if (name === "resolvePolicyInvalid") continue;
			expect(got[name]?.returned, name).toEqual(bun[name]);
		}
		expect((got.validateMenu?.returned as { ok: boolean }).ok).toBe(true);
	}, 60_000);
});
