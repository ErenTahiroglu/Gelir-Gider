import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef } from "react";
import {
	fetchReportCards,
	type ReportCardInput,
	saveReportCard,
} from "../../api/month-report-api";

const QUERY_KEY = ["report-cards"];

export function ReportCardsCard() {
	const client = useQueryClient();
	const cards = useQuery({ queryKey: QUERY_KEY, queryFn: fetchReportCards });
	// One key for one request, so a retry cannot write twice.
	const attempt = useRef({ body: "", key: "" });
	const save = useMutation({
		mutationFn: async (body: ReportCardInput) => {
			const text = JSON.stringify(body);
			if (attempt.current.body !== text) {
				attempt.current = { body: text, key: crypto.randomUUID() };
			}
			await saveReportCard(body, attempt.current.key);
		},
		// A refused write may mean a newer revision: read it for the next try.
		onSettled: () => client.invalidateQueries({ queryKey: QUERY_KEY }),
	});

	return (
		<section className="card mb-4" aria-label="Rapor kartları">
			<h2>Rapor kartları</h2>
			<p>
				İşaretli bir kartın ekstresi ödendiğinde, ertesi gün bir dönem raporu
				hazırlanır. Önceki ödemeler için rapor yazılmaz.
			</p>
			{cards.isError && <p role="alert">Kartlar okunamadı.</p>}
			{cards.data?.cards.length === 0 && <p>Aktif kart yok.</p>}
			{cards.data?.cards.map((card) => (
				<label key={card.id} className="form-label">
					<input
						type="checkbox"
						checked={card.enabled}
						disabled={save.isPending}
						onChange={(e) =>
							save.mutate({
								creditCardId: card.id,
								enabled: e.target.checked,
								expectedRevisionNo: card.revisionNo,
							})
						}
					/>{" "}
					{card.name}
				</label>
			))}
			{save.isError && <p role="alert">Kaydedilemedi. Yeniden dene.</p>}
		</section>
	);
}
