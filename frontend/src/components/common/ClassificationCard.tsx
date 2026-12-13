import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import {
	type ClassificationTarget,
	fetchClassification,
	type SaveClassificationBody,
	saveClassification,
} from "../../api/classification-api";
import {
	ApiError,
	getApiErrorMessage,
	isNetworkUncertainError,
} from "../../api/errors";
import { fetchIncomeSource } from "../../api/income-api";

interface Option {
	value: string;
	label: string;
	disabled?: boolean;
}

interface CardProps {
	target: ClassificationTarget;
	title: string;
	label: string;
	help: string;
	options: Option[];
}

interface Attempt {
	body: SaveClassificationBody;
	key: string;
}

// A 5xx can follow a committed write (lost database or edge acknowledgement).
const outcomeUnknown = (err: unknown) =>
	isNetworkUncertainError(err) ||
	(err instanceof ApiError && err.status >= 500);

function ClassificationCard({
	target,
	title,
	label,
	help,
	options,
}: CardProps) {
	const queryClient = useQueryClient();
	const selectId = useId();
	const queryKey = ["classification", target.kind, target.id];
	const [choice, setChoice] = useState<string | null>(null);
	// The exact request that may or may not have reached the server.
	const [uncertain, setUncertain] = useState<Attempt | null>(null);

	const current = useQuery({
		queryKey,
		queryFn: () => fetchClassification(target),
		retry: false,
	});
	const save = useMutation({
		mutationFn: (attempt: Attempt) =>
			saveClassification(target, attempt.body, attempt.key),
		onSuccess: () => {
			setUncertain(null);
		},
		onError: (err, attempt) => {
			setUncertain(outcomeUnknown(err) ? attempt : null);
		},
		// Whatever happened, show what the server holds now.
		onSettled: async () => {
			await queryClient.invalidateQueries({ queryKey });
			setChoice(null);
		},
	});

	const stored = current.data?.value ?? "";
	const selected = choice ?? stored;

	return (
		<div className="card p-6 mb-4" data-testid="classification-card">
			<h2 className="text-lg font-semibold">{title}</h2>
			<p className="text-sm text-secondary mb-3">{help}</p>
			{current.isError ? (
				<div
					className="alert alert-danger"
					role="alert"
					data-testid="classification-load-error"
				>
					<span>{getApiErrorMessage(current.error)}</span>
					<button
						type="button"
						className="btn btn-sm btn-secondary"
						onClick={() => void current.refetch()}
					>
						Yeniden Dene
					</button>
				</div>
			) : current.isPending ? (
				<p className="text-muted text-sm">Yükleniyor...</p>
			) : (
				<div className="flex flex-wrap items-end gap-2">
					<div className="form-group">
						<label htmlFor={selectId}>{label}</label>
						<select
							id={selectId}
							className="form-control"
							value={selected}
							disabled={save.isPending || uncertain !== null}
							onChange={(e) => {
								save.reset();
								setChoice(e.target.value);
							}}
							data-testid="classification-select"
						>
							<option value="" disabled>
								Henüz belirlenmedi
							</option>
							{options.map((o) => (
								<option key={o.value} value={o.value} disabled={o.disabled}>
									{o.label}
								</option>
							))}
						</select>
					</div>
					<button
						type="button"
						className="btn btn-primary"
						disabled={
							save.isPending ||
							uncertain !== null ||
							!selected ||
							selected === stored
						}
						onClick={() =>
							save.mutate({
								body: {
									value: selected,
									expectedRevisionNo: current.data?.revisionNo ?? null,
								},
								key: crypto.randomUUID(),
							})
						}
						data-testid="classification-save"
					>
						Kaydet
					</button>
				</div>
			)}
			{uncertain ? (
				<div className="alert alert-warning mt-3" role="alert">
					<span>
						İsteğin sonucu alınamadı. Aynı isteği güvenle yeniden
						gönderebilirsiniz.
					</span>
					<button
						type="button"
						className="btn btn-sm btn-secondary"
						disabled={save.isPending}
						onClick={() => save.mutate(uncertain)}
						data-testid="classification-retry"
					>
						Yeniden Dene
					</button>
					<button
						type="button"
						className="btn btn-sm btn-secondary"
						disabled={save.isPending}
						onClick={() => {
							// The server value was read again after the attempt.
							setUncertain(null);
							save.reset();
						}}
						data-testid="classification-dismiss"
					>
						Vazgeç
					</button>
				</div>
			) : save.isError ? (
				<div
					className="alert alert-danger mt-3"
					role="alert"
					data-testid="classification-error"
				>
					{getApiErrorMessage(save.error)}
				</div>
			) : null}
		</div>
	);
}

export function GoalPurposeCard({
	goalId,
	hasTargetDate,
}: {
	goalId: string;
	hasTargetDate: boolean;
}) {
	return (
		<ClassificationCard
			key={goalId}
			target={{ kind: "goal", id: goalId }}
			title="Hedefin Amacı"
			label="Amaç"
			help="Hedefin ne için olduğunu kaydeder; seçim bütçe hesaplamalarında kullanılır. Para aktarmaz, otomatik ayırma başlatmaz."
			options={[
				{
					value: "INTERNATIONAL_MOBILITY",
					label: "Yurt dışı programı veya seyahati",
				},
				{
					value: "DATE_BOUND_NECESSARY_PURCHASE",
					label: hasTargetDate
						? "Tarihe bağlı zorunlu alım"
						: "Tarihe bağlı zorunlu alım (hedef tarihi gerekir)",
					disabled: !hasTargetDate,
				},
				{
					value: "PLANNED_DISCRETIONARY",
					label: "Planlı isteğe bağlı harcama",
				},
				{ value: "OTHER", label: "Diğer" },
			]}
		/>
	);
}

/** Renders only for a receipt whose source is family support. */
export function SupportRoleCard({
	incomeReceiptId,
	sourceId,
}: {
	incomeReceiptId: string;
	sourceId: string;
}) {
	const source = useQuery({
		queryKey: ["income-source", sourceId],
		queryFn: () => fetchIncomeSource(sourceId),
		retry: false,
	});
	if (source.isError) {
		return (
			<div
				className="alert alert-danger mb-4"
				role="alert"
				data-testid="classification-source-error"
			>
				<span>Gelir kaynağı okunamadı; destek rolü gösterilemiyor.</span>
				<button
					type="button"
					className="btn btn-sm btn-secondary"
					onClick={() => void source.refetch()}
				>
					Yeniden Dene
				</button>
			</div>
		);
	}
	if (source.data?.nature !== "SUPPORT") return null;
	return (
		<ClassificationCard
			key={incomeReceiptId}
			target={{ kind: "support", id: incomeReceiptId }}
			title="Aile Desteğinin Rolü"
			label="Rol"
			help="Yalnızca bu tahsilatın rolünü kaydeder; yeni tahsilat veya muhasebe kaydı oluşturmaz. Seçim bütçe hesaplamalarında kullanılır: yalnızca planlı destek o ayın gerçekleşen gelirine eklenir; hiçbir rol düzenli gelir tabanına girmez. Aile dışı hediye bağımsız gelir sayılmaz; hediye içeren dönem için mevcut ödeme kontrol raporu hesaplanamaz. Alacak tahsilatı (geri ödeme) için kullanmayın."
			options={[
				{ value: "PLANNED_FAMILY_GIFT", label: "Planlı aile desteği" },
				{
					value: "DEFICIT_FAMILY_SUPPORT",
					label: "Açık kapatmak için aile desteği",
				},
				{ value: "OTHER_GIFT", label: "Aile dışından hediye" },
			]}
		/>
	);
}
