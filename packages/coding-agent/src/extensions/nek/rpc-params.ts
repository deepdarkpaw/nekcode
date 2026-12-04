/** Parameter checks shared by the nek RPC handlers; errors name the method, as the GUI shows them. */

/** `params` as an object, or an error naming `method`. */
export function rpcParams(params: unknown, method: string): Record<string, unknown> {
	if (typeof params !== "object" || params === null || Array.isArray(params)) {
		throw new Error(`${method} params must be an object.`);
	}
	return params as Record<string, unknown>;
}

/** The non-empty string `params[key]`, or an error naming `method` and `key`. */
export function rpcString(params: unknown, key: string, method: string): string {
	const value = rpcParams(params, method)[key];
	if (typeof value !== "string" || value.length === 0) throw new Error(`${method} requires a non-empty ${key}.`);
	return value;
}
