/** An error Ajv's generated validators report (the subset of Ajv's `ErrorObject` this library reads). */
export type ValidationErrorObject = {
	instancePath: string;
	keyword: string;
	params: Record<string, unknown>;
	message?: string;
};

/** What a validator in `src/generated/` looks like: a predicate that leaves its errors on itself, like Ajv's `compile`. */
export type CompiledValidator = ((value: unknown) => boolean) & {
	errors?: ValidationErrorObject[] | null;
};
