/** The database keeps the pools of the Midas account covered (0021). */
export function isMidasShort(err: unknown): boolean {
	for (let e = err; e instanceof Error; e = e.cause) {
		if (e.message.includes("Midas cross-ledger solvency violation"))
			return true;
	}
	return false;
}

export async function orMidasShort<T>(
	work: () => Promise<T>,
	refusal: () => Error,
): Promise<T> {
	try {
		return await work();
	} catch (err) {
		throw isMidasShort(err) ? refusal() : err;
	}
}
