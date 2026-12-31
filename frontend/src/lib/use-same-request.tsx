import { type ReactNode, useRef, useState } from "react";
import { isNetworkUncertainError } from "../api/errors";

type Request = (idempotencyKey: string) => Promise<unknown>;

/**
 * Keeps one write as it was first sent, body and key, until the server refuses
 * it. A retry after a lost answer is then a replay, also when the record behind
 * the form has been read again. After a success the write stays the same one, so
 * a second press cannot store it again.
 */
export function useSameRequest(messageOf: (error: unknown) => string) {
	const [locked, setLocked] = useState(false);
	const key = useRef(crypto.randomUUID());
	const request = useRef<Request | null>(null);

	/** Forgets it: the window now shows another record, or this one again. */
	function reset() {
		request.current = null;
		key.current = crypto.randomUUID();
		setLocked(false);
	}

	async function send<T>(next: (idempotencyKey: string) => Promise<T>) {
		const again = request.current !== null;
		request.current ??= next;
		setLocked(true);
		try {
			return (await request.current(key.current)) as T;
		} catch (error) {
			if (!isNetworkUncertainError(error, again)) {
				reset();
			}
			throw error;
		}
	}

	return {
		/** The fields belong to a write that was sent. */
		locked,
		send,
		reset,
		say: (error: unknown) =>
			request.current && isNetworkUncertainError(error, true)
				? "İşlemin tamamlanıp tamamlanmadığı doğrulanamadı. Aynı bilgilerle tekrar gönderin; kayıt iki kez oluşmaz."
				: messageOf(error),
	};
}

export function LockedFields({
	locked,
	children,
}: {
	locked: boolean;
	children: ReactNode;
}) {
	return (
		<fieldset
			disabled={locked}
			style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}
		>
			{children}
		</fieldset>
	);
}
