import { policy as generatedPolicy } from "../generated/policy.validator.js";
import type { CompiledValidator } from "../ledger/compiled-validator.js";
import { hundredthsOf } from "./share.js";
import type { BillingPolicy } from "./types.js";

/** The defaults from the tiers spec, "Default billing rules" (owner 2026-11-04). */
export const DEFAULT_POLICY: BillingPolicy = {
	v: 1,
	upgradeGrant: "prorated",
	removeOnFullRefund: true,
	removeOnLostDispute: true,
	giftSessionMonths: 6,
	giftDollarMinimum: 2500,
	giftDollarMonths: 12,
	memberCode: { code: "MEMBER15", percentOff: 15 },
	deductionOrder: "expiry",
	lowCreditThreshold: 2,
	cancelCutoffHours: 24,
	noShow: "spend",
	lateCancel: "spend",
	revenueShare: null,
};

/**
 * The `org` every command that draws carries (`track`, `check`, `finalize`, `updateBalance`, `deleteBalance`,
 * `recalculateBalance`): the engine reads its deduction settings from it, per command. The
 * policy's `deductionOrder` is the only setting that varies; the others are the family service's fixed choices.
 */
export const commandOrg = (policy: BillingPolicy) => ({
	config: {
		reverse_deduction_order: false,
		block_overdue_entitlements: false,
		include_past_due: true,
		// A policy read back from an event published before the field existed has none: that is the default.
		deduction_order: policy.deductionOrder ?? DEFAULT_POLICY.deductionOrder,
	},
});

/** `schema/catalog/policy.v1.json`, compiled at build time (`bun schema/validators-build.ts`): nothing compiles at run time. */
const validate: CompiledValidator = generatedPolicy;

/**
 * A school's `catalog/policy.json` over the defaults. `overrides` is null/undefined (all defaults) or an object
 * naming only what it changes; an unknown key or a wrong value throws, naming each problem.
 */
export const resolvePolicy = (overrides: unknown): BillingPolicy => {
	if (overrides === null || overrides === undefined)
		return structuredClone(DEFAULT_POLICY);
	if (!validate(overrides)) {
		const why = (validate.errors ?? [])
			.map((e) => {
				const where = e.instancePath || "policy";
				const extra =
					e.keyword === "additionalProperties"
						? ` (${String((e.params as { additionalProperty: string }).additionalProperty)})`
						: "";
				return `${where} ${e.message ?? "is invalid"}${extra}`;
			})
			.join("; ");
		throw new Error(`policy is invalid: ${why}`);
	}
	// The schema bounds the rate (0 to 100); "at most two decimals" is checked here, not as a `multipleOf` that a plain Ajv
	// gets wrong in floating point (0.07 / 0.01 is 7.000000000000001).
	const percent = (overrides as Partial<BillingPolicy>).revenueShare?.percent;
	if (percent !== undefined && hundredthsOf(percent) === null)
		throw new Error(
			`policy is invalid: /revenueShare/percent must be a percent from 0 to 100 with at most two decimals, got ${String(percent)}`,
		);
	return structuredClone({
		...DEFAULT_POLICY,
		...(overrides as Partial<BillingPolicy>),
		v: 1,
	});
};
