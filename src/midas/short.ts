/** The database keeps the pools of the Midas account covered (0021). */
export async function orMidasShort<T>(
	work: () => Promise<T>,
	refusal: () => Error,
): Promise<T> {
	try {
		return await work();
	} catch (err) {
		for (let e = err; e instanceof Error; e = e.cause) {
			if (e.message.includes("Midas cross-ledger solvency violation")) {
				throw refusal();
			}
		}
		throw err;
	}
}
