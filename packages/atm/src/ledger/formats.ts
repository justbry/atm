const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DECIMAL = /^-?\d+(\.\d+)?$/;

/**
 * The ledger schemas' custom `format`s. The generated validator (`src/generated/ledger.validator.ts`) imports these by
 * name; the parity test checks them against the original `addFormat` definitions on Ajv's own compile.
 */
export const ledgerFormats = {
	"date-time": {
		type: "string",
		validate: (s: string): boolean =>
			DATE_TIME.test(s) && !Number.isNaN(Date.parse(s)),
	},
	date: {
		type: "string",
		validate: (s: string): boolean =>
			DATE.test(s) &&
			!Number.isNaN(Date.parse(`${s}T00:00:00Z`)) &&
			new Date(`${s}T00:00:00Z`).toISOString().startsWith(s),
	},
	decimal: {
		type: "string",
		validate: (s: string): boolean => DECIMAL.test(s),
	},
} as const;
