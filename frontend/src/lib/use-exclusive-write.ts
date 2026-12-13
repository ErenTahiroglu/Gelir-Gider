import { useState } from "react";
import { ApiError, isNetworkUncertainError } from "../api/errors";

/** The server may or may not have stored the write. */
const outcomeUnknown = (error: unknown) =>
	!(error instanceof ApiError) ||
	isNetworkUncertainError(error) ||
	error.status >= 500 ||
	error.status === 408 ||
	error.status === 429;

/** One write with its body and idempotency key fixed, so a retry is identical. */
export interface ExclusiveWrite {
	send: () => Promise<unknown>;
	done: () => void;
}

/**
 * One write at a time. While an outcome is unknown the form is locked: only the
 * identical request can be sent again, or the list is read and the write given
 * up.
 */
export function useExclusiveWrite({
	refresh,
	reread,
	reset,
}: {
	refresh: () => Promise<unknown>;
	reread: () => Promise<{ isError: boolean }>;
	reset: () => void;
}) {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [saved, setSaved] = useState(false);
	const [pending, setPending] = useState<ExclusiveWrite | null>(null);

	async function run(write: ExclusiveWrite) {
		setBusy(true);
		setError(null);
		setSaved(false);
		try {
			await write.send();
			setPending(null);
			write.done();
			setSaved(true);
		} catch (e) {
			const unknown = outcomeUnknown(e);
			setError(
				unknown
					? "Sonuç alınamadı. Aynı bilgilerle tekrar deneyin; kayıt iki kez oluşmaz."
					: (e as ApiError).userMessage,
			);
			setPending(unknown ? write : null);
			if (unknown) return;
			// The record on screen is stale: it has to be opened again.
			if ((e as ApiError).code.endsWith("REVISION_CONFLICT")) reset();
		} finally {
			setBusy(false);
		}
		await refresh();
	}

	/** Gives up the unknown write, but only once the list can be seen. */
	async function checkList() {
		setBusy(true);
		const read = await reread();
		setBusy(false);
		if (read.isError) return;
		setPending(null);
		setError(null);
		reset();
	}

	return {
		/** Nothing else can be written while one outcome is open. */
		locked: busy || pending !== null,
		busy,
		error,
		setError,
		saved,
		pending,
		run,
		checkList,
	};
}
