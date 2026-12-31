/**
 * Recommendations of today and the owner's answers. An answer changes only
 * what is shown. A plan is written with the same request as on the plan card,
 * and only when the owner presses the button with the amounts on it.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useId } from "react";
import { saveMonthPlan } from "../../api/month-plan-api";
import {
	answerRecommendation,
	type Decision,
	fetchRecommendations,
	type Recommendation,
} from "../../api/recommendation-api";
import { useExclusiveWrite } from "../../lib/use-exclusive-write";
import { WriteStatus } from "../common/WriteStatus";
import { moment, money } from "../month-close/report-text";
import { BehaviorCard } from "./BehaviorCard";
import { MISSING, REASONS, sentences } from "./suggestion-text";

const CERTAINTY = {
	RECORDS_CONFIRMED: "Onayladığın kayıtlara göre",
	RECORDS: "Kayıtlara göre",
	FORECAST: "Tahmin",
} as const;

const ANSWER: Record<Decision, string> = {
	WILL_DO: "Yapacağım",
	LATER: "Sonra hatırlat",
	NOT_FOR_ME: "Bana uygun değil",
	SHOW_AGAIN: "Yeniden göster",
};

type Write = ReturnType<typeof useExclusiveWrite>;

function Suggestion({ item, write }: { item: Recommendation; write: Write }) {
	const id = useId();
	const { title, lines, link } = sentences(item);
	const { kind, subject, period, model } = item;
	const reasons = [
		...new Set([
			...item.reasons,
			...(kind === "BUDGET_PROPOSAL" ? item.evidence.reasons : []),
		]),
	];
	const send = (decision: Decision) => {
		const key = crypto.randomUUID();
		const body = {
			kind,
			subject,
			period,
			model,
			decision,
			expectedRevisionNo: item.revisionNo,
		};
		void write.run({
			send: () => answerRecommendation(body, key),
			done: () => {},
		});
	};
	return (
		<article className="card mb-4" aria-labelledby={id}>
			<h3 id={id}>{title}</h3>
			{lines.map((line) => (
				<p key={line}>{line}</p>
			))}
			{kind === "DATA_MISSING" && (
				<ul>
					{item.evidence.missing.map((code) => (
						<li key={code}>
							<Link to={MISSING[code]?.to ?? "/"}>
								{MISSING[code]?.text ?? code}
							</Link>
						</li>
					))}
				</ul>
			)}
			{kind === "BUDGET_PROPOSAL" &&
				item.evidence.options.map(
					({ id: option, mandatoryCeiling, discretionaryCeiling }) => (
						<p key={option}>
							<button
								type="button"
								className="btn btn-primary"
								disabled={write.locked}
								onClick={() => {
									const key = crypto.randomUUID();
									const body = {
										month: item.evidence.month,
										expectedRevisionNo: item.evidence.expectedRevisionNo,
										mandatoryCeiling,
										discretionaryCeiling,
									};
									void write.run({
										send: () => saveMonthPlan(body, key),
										done: () => {},
									});
								}}
							>
								Planı yaz: zorunlu {money(mandatoryCeiling)}, isteğe bağlı{" "}
								{money(discretionaryCeiling)}
							</button>
						</p>
					),
				)}
			<p>{CERTAINTY[item.certainty]}</p>
			{reasons.length > 0 && (
				<ul>
					{reasons.map((reason) => (
						<li key={reason}>{REASONS[reason] ?? reason}</li>
					))}
				</ul>
			)}
			{link && (
				<p>
					<Link to={link.to}>{link.text}</Link>
				</p>
			)}
			{item.hidden && item.answer && (
				<p>
					Yanıtın: {ANSWER[item.answer.decision]} (
					{moment(item.answer.answeredAt)})
				</p>
			)}
			{!item.safety && (
				<fieldset
					disabled={write.locked}
					style={{ border: 0, padding: 0 }}
					className="flex gap-2"
				>
					{(item.hidden
						? (["SHOW_AGAIN"] as const)
						: (["WILL_DO", "LATER", "NOT_FOR_ME"] as const)
					).map((decision) => (
						<button
							key={decision}
							type="button"
							className="btn btn-secondary"
							aria-label={`${ANSWER[decision]}: ${title}`}
							onClick={() => send(decision)}
						>
							{ANSWER[decision]}
						</button>
					))}
				</fieldset>
			)}
		</article>
	);
}

export function SuggestionsPage() {
	const client = useQueryClient();
	const query = useQuery({
		queryKey: ["recommendations"],
		queryFn: fetchRecommendations,
		// Every record can change it.
		staleTime: 0,
	});
	const write = useExclusiveWrite({
		refresh: () =>
			client.invalidateQueries({
				predicate: ({ queryKey }) =>
					/recommendations|month-plan/.test(String(queryKey[0])),
			}),
		reread: () => query.refetch(),
		reset: () => {},
	});
	const items = query.data?.items ?? [];
	const shown = items.filter((item) => !item.hidden);
	const hidden = items.filter((item) => item.hidden);
	const list = (of: Recommendation[]) =>
		of.map((item) => (
			<Suggestion
				key={`${item.kind}-${item.subject}-${item.period}`}
				item={item}
				write={write}
			/>
		));
	return (
		<div className="page-container">
			<h1>Öneriler</h1>
			<p>
				Kayıtlarından sabit kurallarla çıkar. Hiçbir öneri kendiliğinden para
				taşımaz veya planını değiştirmez.
			</p>
			{query.isPending && <p>Okunuyor…</p>}
			{query.isError && <p role="alert">Öneriler okunamadı.</p>}
			<WriteStatus write={write} />
			{query.data && (
				<>
					<section aria-label="Bugünün önerileri">
						{shown.length === 0 && <p>Şu anda gösterilecek bir öneri yok.</p>}
						{list(shown)}
					</section>
					{hidden.length > 0 && (
						<details className="mb-4">
							<summary>Kenara koyduklarım ({hidden.length})</summary>
							{list(hidden)}
						</details>
					)}
					<BehaviorCard behavior={query.data.behavior} />
				</>
			)}
		</div>
	);
}
