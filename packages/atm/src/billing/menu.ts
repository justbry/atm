/**
 * The school's menu: validation and the public view. Pure. The JSON Schema (`schema/catalog/menu.v1.json`) carries the
 * limits of the family service's `MenuSchema`; `validateMenu` adds the rules a schema cannot say (the family service's
 * `menuProblems`, plus the web editor's duplicate-name rules).
 */
import { menu as generatedMenuValidator } from "../generated/menu.validator.js";
import type {
	CompiledValidator,
	ValidationErrorObject,
} from "../ledger/compiled-validator.js";
import { commodityProblems } from "./commodity.js";
import type { Menu, MenuTier, MenuValidation } from "./types.js";

/** Per audience (`MenuTier.audience`); a menu with no audiences is one audience. */
export const MAX_TIERS = 4;
/** Per audience, like `MAX_TIERS`. */
export const MAX_ADDONS = 6;
export const MAX_FEATURES = 12;
/** Most audiences one menu sells to: the schema's caps on tiers and add-ons are this many audiences' worth. */
export const MAX_AUDIENCES = 6;
/** A tier sold in quantities offers at most this many counts, each from 1 to `MAX_QUANTITY`. */
export const MAX_QUANTITIES = 6;
export const MAX_QUANTITY = 50;
/**
 * Stripe refuses an amount above 99,999,999 (in the currency's smallest unit). A tier's price is per unit, so the largest
 * count it is sold in has to keep the line's total under it, or the checkout is refused at Stripe, not here.
 */
export const MAX_LINE_TOTAL = 99_999_999;

/** The counts a tier is sold in: its `quantities`, else one at a time. */
export const quantitiesOf = (tier: MenuTier): readonly number[] =>
	tier.quantities ?? [1];

/** `schema/catalog/menu.v1.json`, compiled at build time (`bun schema/validators-build.ts`): nothing compiles at run time. */
const validator = (): CompiledValidator => generatedMenuValidator;

const isObj = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v);
const trimStr = (v: unknown): unknown => (typeof v === "string" ? v.trim() : v);

/** Copy with the text fields trimmed (the family service trims on decode); anything not the right shape is left for the schema to refuse. */
function trimmed(input: unknown): unknown {
	if (!isObj(input)) return input;
	const each = (
		v: unknown,
		f: (o: Record<string, unknown>) => Record<string, unknown>,
	) => (Array.isArray(v) ? v.map((x) => (isObj(x) ? f(x) : x)) : v);
	return {
		...input,
		currency:
			typeof input.currency === "string"
				? input.currency.trim().toLowerCase()
				: input.currency,
		features: each(input.features, (f) => ({
			...f,
			name: trimStr(f.name),
			unit: isObj(f.unit)
				? { ...f.unit, one: trimStr(f.unit.one), other: trimStr(f.unit.other) }
				: f.unit,
		})),
		tiers: each(input.tiers, (t) => ({
			...t,
			name: trimStr(t.name),
			blurb: trimStr(t.blurb),
		})),
		addons: each(input.addons, (a) => ({ ...a, name: trimStr(a.name) })),
	};
}

const pathOf = (e: ValidationErrorObject): string => {
	const base = e.instancePath.split("/").slice(1).join(".");
	const extra =
		e.keyword === "required"
			? String((e.params as { missingProperty: string }).missingProperty)
			: e.keyword === "additionalProperties"
				? String(
						(e.params as { additionalProperty: string }).additionalProperty,
					)
				: "";
	return [base, extra].filter(Boolean).join(".") || "menu";
};

/** An IANA zone the runtime knows (`Intl` throws for any other name). */
export function validTimeZone(tz: string): boolean {
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: tz });
		return true;
	} catch {
		return false;
	}
}

const dup = (xs: string[]) => new Set(xs).size !== xs.length;

/** Whether an item with this audience is sold to `audience`: an item with none is sold to every audience. */
const soldTo = (itemAudience: string | undefined, audience: string): boolean =>
	itemAudience === undefined || itemAudience === audience;

/** The audiences a menu's tiers and add-ons name, in the order they first appear. */
const audiencesOf = (m: Menu): string[] => [
	...new Set(
		[...m.tiers, ...m.addons].flatMap((item) =>
			item.audience === undefined ? [] : [item.audience],
		),
	),
];

/**
 * The limits a schema cannot say once a menu sells to audiences: at most `MAX_TIERS` tiers and `MAX_ADDONS` add-ons sold
 * to each audience (an item with no audience counts toward each, and a menu with none is one audience), and at most
 * `MAX_AUDIENCES` audiences. Dotted paths: `tiers`, `addons`, or the first item whose audience is one too many.
 */
function audienceProblems(m: Menu): string[] {
	const bad: string[] = [];
	const audiences = audiencesOf(m);
	const allowed = new Set(audiences.slice(0, MAX_AUDIENCES));
	const extra = (item: { audience?: string }) =>
		item.audience !== undefined && !allowed.has(item.audience);
	const extraTier = m.tiers.findIndex(extra);
	const extraAddon = m.addons.findIndex(extra);
	if (extraTier >= 0) bad.push(`tiers.${extraTier}.audience`);
	else if (extraAddon >= 0) bad.push(`addons.${extraAddon}.audience`);
	// A menu with no audiences is one unnamed audience: the limits of a school's menu before audiences.
	const groups: (string | undefined)[] =
		audiences.length > 0 ? audiences : [undefined];
	const over = (items: readonly { audience?: string }[], limit: number) =>
		groups.some(
			(audience) =>
				items.filter(
					(item) => audience === undefined || soldTo(item.audience, audience),
				).length > limit,
		);
	if (over(m.tiers, MAX_TIERS)) bad.push("tiers");
	if (over(m.addons, MAX_ADDONS)) bad.push("addons");
	// Each prefix names an audience the menu sells to, and one holder id has at most one audience: no prefix starts another.
	const prefixes = Object.entries(m.holderPrefixes ?? {});
	for (const [audience, prefix] of prefixes) {
		const startsAnother = prefixes.some(
			([other, otherPrefix]) =>
				other !== audience && otherPrefix.startsWith(prefix),
		);
		if (!audiences.includes(audience) || startsAnother)
			bad.push(`holderPrefixes.${audience}`);
	}
	return bad;
}

/** Why a pay-what-you-can add-on is not one: dotted paths. */
function payWhatYouCanProblems(
	addon: Menu["addons"][number],
	i: number,
): string[] {
	const range = addon.price.payWhatYouCan;
	if (!range) return [];
	const bad: string[] = [];
	const base = `addons.${i}.price`;
	// Stripe takes a customer-chosen price for one-time payments only, with no coupon; it is a payment, not credits.
	if (addon.price.every !== "once") bad.push(`${base}.every`);
	if (addon.gift) bad.push(`addons.${i}.gift`);
	if (addon.grants.length > 0) bad.push(`addons.${i}.grants`);
	if (range.maximum < addon.price.amount)
		bad.push(`${base}.payWhatYouCan.maximum`);
	const { preset } = range;
	if (
		preset !== undefined &&
		(preset < addon.price.amount || preset > range.maximum)
	)
		bad.push(`${base}.payWhatYouCan.preset`);
	return bad;
}

/** The rules a schema cannot say, on a menu that passed the schema. Dotted paths of what fails, and a sentence for those a path does not explain. */
function crossProblems(m: Menu): { bad: string[]; messages: string[] } {
	const bad: string[] = audienceProblems(m);
	const messages: string[] = [];
	if (!validTimeZone(m.timeZone)) bad.push("timeZone");
	if (dup(m.features.map((f) => f.id))) bad.push("features");
	for (const problem of commodityProblems(m.features)) {
		bad.push(problem.path);
		messages.push(problem.message);
	}
	m.features.forEach((f, i) => {
		if (
			m.features.findIndex(
				(g) => g.name.toLowerCase() === f.name.toLowerCase(),
			) !== i
		)
			bad.push(`features.${i}.name`);
	});
	if (dup(m.tiers.map((t) => t.id))) bad.push("tiers");
	m.tiers.forEach((t, i) => {
		if (
			m.tiers.findIndex(
				(g) => g.name.toLowerCase() === t.name.toLowerCase(),
			) !== i
		)
			bad.push(`tiers.${i}.name`);
	});
	if (dup(m.addons.map((a) => a.id))) bad.push("addons");
	const featureIds = new Set(m.features.map((f) => f.id));
	const grants = (base: string, gs: Menu["tiers"][number]["grants"]) => {
		if (gs.some((g) => !featureIds.has(g.featureId))) bad.push(base);
		if (dup(gs.map((g) => g.featureId))) bad.push(base);
	};
	m.tiers.forEach((t, i) => {
		if (dup(t.prices.map((p) => p.interval))) bad.push(`tiers.${i}.prices`);
		grants(`tiers.${i}.grants`, t.grants);
		// The schema has each count unique and in range; the order is for the buyer's picker and stable diffs.
		const counts = t.quantities ?? [];
		if (counts.some((q, j) => j > 0 && q <= (counts[j - 1] ?? 0)))
			bad.push(`tiers.${i}.quantities`);
		const largest = Math.max(1, ...counts);
		t.prices.forEach((p, j) => {
			if (typeof p.amount === "number" && p.amount * largest > MAX_LINE_TOTAL)
				bad.push(`tiers.${i}.prices.${j}.amount`);
		});
	});
	const codes = m.codes ?? [];
	if (dup(codes.map((c) => c.id))) bad.push("codes");
	const tierIds = new Set(m.tiers.map((t) => t.id));
	const seenCodes = new Set<string>();
	codes.forEach((c, i) => {
		// Stripe compares a code without case, so two that differ only in case are one code.
		const folded = c.code.toLowerCase();
		if (seenCodes.has(folded)) bad.push(`codes.${i}.code`);
		seenCodes.add(folded);
		if (c.tierIds?.some((id) => !tierIds.has(id)))
			bad.push(`codes.${i}.tierIds`);
		// A code limited to intervals none of its tiers is priced at could never be applied.
		const { intervals } = c;
		const covered = m.tiers.filter((t) =>
			c.tierIds ? c.tierIds.includes(t.id) : t.public,
		);
		if (
			intervals &&
			!covered.some((t) => t.prices.some((p) => intervals.includes(p.interval)))
		)
			bad.push(`codes.${i}.intervals`);
	});
	m.addons.forEach((a, i) => {
		grants(`addons.${i}.grants`, a.grants);
		bad.push(...payWhatYouCanProblems(a, i));
		if (!a.gift) return;
		// A gift is one purchase: sessions are the grants, a dollar certificate holds none.
		if (a.price.every !== "once") bad.push(`addons.${i}.gift`);
		if ((a.gift === "sessions") === (a.grants.length === 0))
			bad.push(`addons.${i}.grants`);
	});
	return { bad, messages };
}

/** Checks an unknown value against the menu schema and the cross-field rules. On success the menu has trimmed text. */
export function validateMenu(input: unknown): MenuValidation {
	const value = trimmed(input);
	const validate = validator();
	if (!validate(value))
		return {
			ok: false,
			problems: [...new Set((validate.errors ?? []).map(pathOf))],
		};
	const menu = value as Menu;
	const { bad, messages } = crossProblems(menu);
	const problems = [...new Set(bad)];
	return problems.length
		? { ok: false, problems, ...(messages.length ? { messages } : {}) }
		: { ok: true, menu };
}

/**
 * Whether `familyId` may buy what is sold to `audience`: true when the audience has no prefix in `menu.holderPrefixes` (or
 * the item has no audience), else when the id starts with the prefix and has more after it.
 */
export const holderInAudience = (
	m: Menu,
	audience: string | undefined,
	familyId: string,
): boolean => {
	const prefix =
		audience === undefined ? undefined : m.holderPrefixes?.[audience];
	return (
		prefix === undefined ||
		(familyId.startsWith(prefix) && familyId.length > prefix.length)
	);
};

/** What stops a valid menu from being published: nothing to sell, or no public tier. Dotted paths. */
export function publishProblems(menu: Menu): string[] {
	return menu.tiers.some((t) => t.public) ? [] : ["tiers"];
}

/**
 * What a visitor may see: tiers the school did not make public are drafts, left out and never sold. With `audience`, one
 * audience's page: only the tiers and add-ons sold to it (theirs, and those with no audience).
 */
export const publicMenu = (m: Menu, audience?: string): Menu =>
	audience === undefined
		? { ...m, tiers: m.tiers.filter((t) => t.public) }
		: {
				...m,
				tiers: m.tiers.filter((t) => t.public && soldTo(t.audience, audience)),
				addons: m.addons.filter((a) => soldTo(a.audience, audience)),
			};

export type { CommodityProblem } from "./commodity.js";
export { commodityProblems };
export type { MenuValidation };
