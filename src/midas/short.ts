import { causedBy } from "../lib/caused-by";

/** The database keeps the pools of the Midas account covered (0021). */
export const isMidasShort = (err: unknown) =>
	causedBy(err, "Midas cross-ledger solvency violation");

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
