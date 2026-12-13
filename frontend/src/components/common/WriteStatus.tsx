import type { useExclusiveWrite } from "../../lib/use-exclusive-write";

/** The result of the last write, and the two ways out of an unknown one. */
export function WriteStatus({
	write,
}: {
	write: ReturnType<typeof useExclusiveWrite>;
}) {
	const { error, saved, pending, busy, run, checkList } = write;
	return (
		<>
			{error && (
				<div className="error-alert" role="alert">
					{error}
				</div>
			)}
			{saved && <p role="status">Kaydedildi.</p>}
			{pending && (
				<p>
					<button
						type="button"
						className="btn btn-primary"
						disabled={busy}
						onClick={() => void run(pending)}
					>
						Tekrar dene
					</button>{" "}
					<button
						type="button"
						className="btn btn-secondary"
						disabled={busy}
						onClick={() => void checkList()}
					>
						Listeyi kontrol et
					</button>
				</p>
			)}
		</>
	);
}
