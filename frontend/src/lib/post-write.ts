/**
 * G1-E Defect B: a write that the server already accepted must never look like a
 * failed write. Steps that run AFTER a successful write (cache refresh,
 * navigation) are wrapped so that a failure there is reported as "saved, but the
 * screen could not update" instead of a raw error that invites a duplicate entry.
 */
export const SAVED_BUT_SCREEN_FAILED_MESSAGE =
	"Kayıt sunucuya kaydedildi, ancak ekran güncellenirken bir sorun oluştu. Aynı kaydı yeniden girmeyin; ilgili listeden kontrol edin.";

export class PostWriteError extends Error {
	constructor() {
		super(SAVED_BUT_SCREEN_FAILED_MESSAGE);
		this.name = "PostWriteError";
	}
}

export async function runAfterWrite(step: () => void | Promise<void>) {
	try {
		await step();
	} catch {
		throw new PostWriteError();
	}
}

/** Returns the id, or throws when a successful response lacks it. */
export function requireId(value: unknown): string {
	if (typeof value !== "string" || value.length === 0) {
		throw new Error("missing id in response");
	}
	return value;
}

/**
 * A 4xx answer other than these is a definite rejection: the server validated
 * the request and stored nothing. 409 (in-flight/idempotency state), 408, 5xx
 * and the answers from before the write (401, 403, 429) leave the outcome of an
 * earlier attempt open.
 */
export function isDefiniteRejection(status: number): boolean {
	return (
		status >= 400 && status < 500 && ![401, 403, 408, 409, 429].includes(status)
	);
}
