/**
 * What the card already owed when the owner started to record it. Without it the
 * card debt is too low, and the first statement cannot be paid.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import {
	type CardOpening,
	correctCardOpening,
	fetchCardOpening,
	recordCardOpening,
	voidCardOpening,
} from "../../api/card-opening-api";
import { getIstanbulCalendarDate } from "../../lib/istanbul-date";
import { formatMoneyToTry, normalizeTurkishMoneyInput } from "../../lib/money";
import { useExclusiveWrite } from "../../lib/use-exclusive-write";
import { WriteStatus } from "../common/WriteStatus";

const dayOf = (instant: string) =>
	getIstanbulCalendarDate(new Date(instant)).dateString;

export function CardOpeningDebt({ cardId }: { cardId: string }) {
	const client = useQueryClient();
	const query = useQuery({
		queryKey: ["card-opening", cardId],
		queryFn: () => fetchCardOpening(cardId),
	});
	const [mode, setMode] = useState<"SHOW" | "EDIT" | "CANCEL">("SHOW");
	const show = () => setMode("SHOW");
	const write = useExclusiveWrite({
		refresh: () =>
			client.invalidateQueries({
				predicate: ({ queryKey }) =>
					/card|dashboard|cash-flow|month-close|midas|ledger|transactions|recommendations/.test(
						String(queryKey[0]),
					),
			}),
		reread: () => query.refetch(),
		reset: show,
	});
	const opening = query.data?.openingBalance ?? null;
	const active = opening?.status === "POSTED";

	return (
		<section
			className="card"
			aria-labelledby="card-opening"
			style={{ padding: "1.25rem", marginBottom: "1.5rem" }}
		>
			<h2 id="card-opening">Başlangıç borcu</h2>
			{query.isPending && <p>Okunuyor…</p>}
			{query.isError && <p role="alert">Başlangıç borcu okunamadı.</p>}
			{query.data && !opening && (
				<p>
					Kartı kullanmaya bu uygulamadan önce başladıysan, seçtiğin günün
					başındaki toplam borcu yaz: ödenmemiş ekstre ve henüz ekstreye
					girmemiş harcamalar birlikte. O günden önceki harcamaları ayrıca
					girme. Borcun yoksa boş bırak.
				</p>
			)}
			{opening && !active && (
				<p>Bu kartın başlangıç borcu iptal edildi; yeniden yazılamaz.</p>
			)}
			{opening && active && mode !== "EDIT" && (
				<p>
					{dayOf(opening.occurredAt).split("-").reverse().join(".")} gününün
					başında {formatMoneyToTry(opening.amount)} borç vardı.
				</p>
			)}
			{opening && active && mode === "SHOW" && (
				<p>
					<button
						type="button"
						className="btn btn-sm btn-secondary"
						disabled={write.locked}
						onClick={() => setMode("EDIT")}
					>
						Düzelt
					</button>{" "}
					<button
						type="button"
						className="btn btn-sm btn-secondary"
						disabled={write.locked}
						onClick={() => setMode("CANCEL")}
					>
						İptal et
					</button>
				</p>
			)}
			{opening && active && mode === "CANCEL" && (
				<>
					<p>
						Tutar yanlışsa "Düzelt" yeterlidir. İptal edilen başlangıç borcu bu
						karta yeniden yazılamaz.
					</p>
					<button
						type="button"
						className="btn btn-sm btn-danger"
						disabled={write.locked}
						onClick={() => {
							const key = crypto.randomUUID();
							const body = {
								expectedRevisionNo: opening.revisionNo,
								occurredAt: new Date().toISOString(),
							};
							void write.run({
								send: () => voidCardOpening(cardId, opening.eventId, body, key),
								done: show,
							});
						}}
					>
						Evet, iptal et
					</button>{" "}
					<button
						type="button"
						className="btn btn-sm btn-secondary"
						disabled={write.locked}
						onClick={show}
					>
						Vazgeç
					</button>
				</>
			)}
			{query.data && (!opening || (active && mode === "EDIT")) && (
				<OpeningForm
					cardId={cardId}
					opening={opening}
					write={write}
					done={show}
				/>
			)}
			<WriteStatus write={write} />
		</section>
	);
}

function OpeningForm({
	cardId,
	opening,
	write,
	done,
}: {
	cardId: string;
	opening: CardOpening | null;
	write: ReturnType<typeof useExclusiveWrite>;
	done: () => void;
}) {
	const today = getIstanbulCalendarDate().dateString;
	const [day, setDay] = useState(opening ? dayOf(opening.occurredAt) : today);
	const [text, setText] = useState(opening?.amount.replace(".", ",") ?? "");

	function submit(event: FormEvent) {
		event.preventDefault();
		const money = normalizeTurkishMoneyInput(text);
		if (!money.valid || !money.canonical) {
			write.setError(money.error ?? "Geçersiz tutar");
			return;
		}
		if (!day) {
			write.setError("Günü seçin.");
			return;
		}
		const body = {
			amount: money.canonical,
			occurredAt: new Date(`${day}T00:00:00+03:00`).toISOString(),
		};
		const key = crypto.randomUUID();
		void write.run({
			send: () =>
				opening
					? correctCardOpening(
							cardId,
							opening.eventId,
							{ expectedRevisionNo: opening.revisionNo, ...body },
							key,
						)
					: recordCardOpening(cardId, body, key),
			done,
		});
	}

	return (
		<form onSubmit={submit} noValidate>
			<fieldset disabled={write.locked} style={{ border: 0, padding: 0 }}>
				<div className="form-group">
					<label className="form-label" htmlFor="opening-day">
						Başlangıç günü
					</label>
					<input
						id="opening-day"
						type="date"
						className="form-input"
						max={today}
						value={day}
						onChange={(e) => setDay(e.target.value)}
					/>
				</div>
				<div className="form-group">
					<label className="form-label" htmlFor="opening-amount">
						O gün başındaki borç (TL)
					</label>
					<input
						id="opening-amount"
						inputMode="decimal"
						className="form-input"
						value={text}
						onChange={(e) => setText(e.target.value)}
					/>
				</div>
				<button type="submit" className="btn btn-primary">
					Kaydet
				</button>{" "}
				{opening && (
					<button type="button" className="btn btn-secondary" onClick={done}>
						Vazgeç
					</button>
				)}
			</fieldset>
		</form>
	);
}
