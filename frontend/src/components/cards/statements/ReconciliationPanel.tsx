/**
 * Statement reconciliation: split one statement amount into purchases and
 * adjustments. The server decides whether it balances; this screen only shows
 * the difference. It never fills an amount the user did not ask for.
 */

import {
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { mapCreditCardError } from "../../../api/credit-card-errors";
import { ApiError, isNetworkUncertainError } from "../../../api/errors";
import { fetchAllActivePeople } from "../../../api/people-api";
import {
	type AdjustmentKind,
	type DraftPurchase,
	fetchReconciliation,
	fetchReconciliationDraft,
	type ReconciliationComponent,
	type ReconciliationStatus,
	type ReconciliationView,
	type SaveReconciliationBody,
	saveReconciliation,
} from "../../../api/reconciliation-api";
import {
	formatCentsToCanonical,
	formatCentsToTry,
	formatMoneyToTry,
	normalizeTurkishMoneyInput,
	parseMoneyToCents,
} from "../../../lib/money";

const STATUS_LABEL: Record<ReconciliationStatus, string> = {
	NONE: "Henüz mutabık değil",
	UNSEALED: "Tamamlanmamış kayıt",
	VOIDED: "Mutabakat iptal edilmiş",
	STATEMENT_VOID: "Ekstre iptal edilmiş",
	STALE: "Güncel değil",
	RECONCILED: "Mutabık",
};

const KIND_LABEL: Record<AdjustmentKind, string> = {
	FEE: "Kart ücreti",
	INTEREST: "Faiz",
	CARRY_OVER: "Önceki dönemden devreden",
	FX_ADJUSTMENT: "Kur farkı",
	REFUND: "İade satırı (düşülür)",
	OTHER: "Diğer",
};

const column = {
	display: "flex",
	flexDirection: "column",
	gap: "0.75rem",
} as const;

const statusKey = (cardId: string, statementId: string) => [
	"reconciliation",
	cardId,
	statementId,
];

function useReconciliation(cardId: string, statementId: string) {
	return useQuery({
		queryKey: statusKey(cardId, statementId),
		queryFn: () => fetchReconciliation(cardId, statementId),
		retry: false,
		// A statement or purchase edit elsewhere can make the record stale.
		refetchOnMount: "always",
	});
}

export function ReconciliationBadge({
	cardId,
	statementId,
}: {
	cardId: string;
	statementId: string;
}) {
	const { data } = useReconciliation(cardId, statementId);
	if (!data) return null;
	return (
		<span
			className={`badge ${data.status === "RECONCILED" ? "badge-success" : "badge-warning"}`}
			data-testid={`reconciliation-badge-${statementId}`}
		>
			{STATUS_LABEL[data.status]}
		</span>
	);
}

interface Adjustment {
	id: number;
	amount: string;
	kind: AdjustmentKind | "";
	/** "" = the user's own; otherwise a person id. */
	personId: string;
}

interface Attempt {
	body: SaveReconciliationBody;
	key: string;
}

/** The amount fields one selected purchase needs. */
function purchaseFields(p: DraftPurchase) {
	const link = {
		purchaseEventId: p.eventId,
		...(p.split ? { purchaseSplitRevisionId: p.split.splitRevisionId } : {}),
	};
	const own = !p.split || parseMoneyToCents(p.split.userShareAmount) > 0n;
	return [
		...(own
			? [
					{
						id: `${p.eventId}:`,
						label: "kendi payım",
						full: p.split ? p.split.userShareAmount : p.amount,
						free: p.split ? p.split.userRemainingAmount : p.remainingAmount,
						component: { ownership: "PERSONAL" as const, ...link },
					},
				]
			: []),
		...(p.split?.participants ?? []).map((x) => ({
			id: `${p.eventId}:${x.personId}`,
			label: x.displayName,
			full: x.shareAmount,
			free: x.remainingAmount,
			component: {
				ownership: "EXTERNAL_PERSON" as const,
				personId: x.personId,
				...link,
			},
		})),
	];
}

type PurchaseField = ReturnType<typeof purchaseFields>[number];

/**
 * What "Tamamını yaz" can put on one line: the owner's remainder, less what the
 * other lines of the same purchase already hold here. Server values only; the
 * write check still decides.
 */
function fill(
	p: DraftPurchase,
	field: PurchaseField,
	amounts: Record<string, string>,
): { cents: bigint; reason: string | null } {
	let room = parseMoneyToCents(p.remainingAmount);
	for (const other of purchaseFields(p)) {
		if (other.id === field.id) continue;
		const typed = normalizeTurkishMoneyInput(amounts[other.id] ?? "");
		if (typed.valid && typed.canonical) {
			room -= parseMoneyToCents(typed.canonical);
		}
	}
	const owner = parseMoneyToCents(field.free);
	const cents = owner < room ? owner : room > 0n ? room : 0n;
	let reason: string | null = null;
	if (owner === 0n) {
		reason = `Bu pay için kalan tutar yok${p.usedInStatements.length ? "; başka ekstrelerde kullanılmış" : ""}.`;
	} else if (cents === 0n) {
		reason = "Bu harcamanın kalan tutarı diğer satırlara yazılmış.";
	} else if (cents < owner) {
		reason = `Bu harcamada kalan tutar: ${formatCentsToTry(cents)}.`;
	} else if (owner < parseMoneyToCents(field.full)) {
		reason = `Bu pay için kalan: ${formatCentsToTry(owner)}.`;
	}
	return { cents, reason };
}

const purchaseName = (p: DraftPurchase) =>
	`${p.merchant || "Harcama"} (${p.purchaseDate})`;

const READ_ERROR =
	"Bilgiler okunamadı. Bağlantınızı kontrol edip tekrar deneyin.";

// Only these have their own Turkish text; anything else could be server English.
const SAVE_ERRORS = new Set([
	"CREDIT_CARD_INVALID_INPUT",
	"CREDIT_CARD_STATEMENT_NOT_FOUND",
	"CREDIT_CARD_STATEMENT_NOT_OPEN",
	"CREDIT_CARD_STATEMENT_RECONCILIATION_NOT_BALANCED",
	"CREDIT_CARD_STATEMENT_RECONCILIATION_CONFLICT",
	"CREDIT_CARD_STATEMENT_RECONCILIATION_IDEMPOTENCY_CONFLICT",
	"CREDIT_CARD_STATEMENT_RECONCILIATION_OVERALLOCATED",
	"UNAUTHENTICATED",
]);
const saveErrorText = (err: unknown) =>
	err instanceof ApiError && SAVE_ERRORS.has(err.code)
		? mapCreditCardError(err)
		: "İşlem sırasında bir hata oluştu.";

function ReconciliationForm({
	cardId,
	statementId,
	revisionNo,
	onTouched,
	onSaved,
}: {
	cardId: string;
	statementId: string;
	revisionNo: number | null;
	/** Keeps the form mounted once the user has started to fill it. */
	onTouched: () => void;
	onSaved: () => void;
}) {
	const queryClient = useQueryClient();
	const draftKey = ["reconciliation-draft", cardId, statementId];
	const draft = useInfiniteQuery({
		queryKey: draftKey,
		queryFn: ({ pageParam }) =>
			fetchReconciliationDraft(cardId, statementId, pageParam),
		initialPageParam: null as string | null,
		getNextPageParam: (page) => page.nextCursor,
		retry: false,
		refetchOnMount: "always",
	});
	const people = useQuery({
		queryKey: ["people", "active-all"],
		queryFn: () => fetchAllActivePeople(),
	});

	// The record these lines were entered against. Never moves silently.
	const [baseRevision, setBaseRevision] = useState(revisionNo);
	// Selected purchase -> amount and split revision it was selected with.
	const [selected, setSelected] = useState<Record<string, string>>({});
	const [amounts, setAmounts] = useState<Record<string, string>>({});
	const [adjustments, setAdjustments] = useState<Adjustment[]>([]);
	// The exact request that may or may not have reached the server.
	const [uncertain, setUncertain] = useState<Attempt | null>(null);

	const save = useMutation({
		mutationFn: (attempt: Attempt) =>
			saveReconciliation(cardId, statementId, attempt.body, attempt.key),
		onSuccess: async () => {
			setUncertain(null);
			await queryClient.invalidateQueries({
				queryKey: statusKey(cardId, statementId),
			});
			onSaved();
		},
		onError: async (err, attempt) => {
			const unknown = isNetworkUncertainError(err, uncertain !== null);
			setUncertain(unknown ? attempt : null);
			if (!unknown) {
				// Rejected: show what the server holds now.
				await queryClient.invalidateQueries({ queryKey: draftKey });
				await queryClient.invalidateQueries({
					queryKey: statusKey(cardId, statementId),
				});
			}
		},
	});

	// Newer purchases can push a selected one onto a page not loaded yet.
	const purchases = [
		...new Map(
			(draft.data?.pages ?? [])
				.flatMap((page) => page.purchases)
				.map((p) => [p.eventId, p]),
		).values(),
	];
	const selectionMissing = Object.keys(selected).some(
		(eventId) => !purchases.some((p) => p.eventId === eventId),
	);
	const { hasNextPage, isFetching, isFetchNextPageError, fetchNextPage } =
		draft;
	useEffect(() => {
		if (
			selectionMissing &&
			hasNextPage &&
			!isFetching &&
			!isFetchNextPageError
		) {
			void fetchNextPage();
		}
	}, [
		selectionMissing,
		hasNextPage,
		isFetching,
		isFetchNextPageError,
		fetchNextPage,
	]);

	const head = draft.data?.pages[0];
	if (draft.isError && !head) {
		return (
			<div className="error-alert" role="alert">
				<span>{READ_ERROR}</span>
				<button
					type="button"
					className="btn btn-sm btn-secondary"
					onClick={() => void draft.refetch()}
				>
					Yeniden Dene
				</button>
			</div>
		);
	}
	if (!head) return <p className="text-muted text-sm">Yükleniyor...</p>;

	const { statementAmount, statementRevisionId } = head;
	const components: ReconciliationComponent[] = [];
	let total = 0n;
	let invalid = false;
	let missing = false;

	const read = (raw: string, sign = 1n): string | null => {
		if (!raw.trim()) return null;
		const parsed = normalizeTurkishMoneyInput(raw);
		if (!parsed.valid || !parsed.canonical) {
			invalid = true;
			return null;
		}
		total += sign * parseMoneyToCents(parsed.canonical);
		return parsed.canonical;
	};

	for (const p of purchases) {
		if (!(p.eventId in selected)) continue;
		let used = 0;
		for (const field of purchaseFields(p)) {
			const amount = read(amounts[field.id] ?? "");
			if (amount === null) continue;
			used++;
			components.push({
				componentType: "PURCHASE",
				amount,
				...field.component,
			});
		}
		// A selected purchase with no amount is unfinished, not omitted.
		if (used === 0) missing = true;
	}
	for (const a of adjustments) {
		const amount = read(a.amount, a.kind === "REFUND" ? -1n : 1n);
		if (amount === null || a.kind === "") {
			missing = true;
			continue;
		}
		components.push({
			componentType: "ADJUSTMENT",
			amount,
			ownership: a.personId ? "EXTERNAL_PERSON" : "PERSONAL",
			...(a.personId ? { personId: a.personId } : {}),
			adjustmentKind: a.kind,
		});
	}

	const difference = parseMoneyToCents(statementAmount) - total;
	const locked = save.isPending || uncertain !== null;
	const changed = revisionNo !== baseRevision;
	const seenAs = (p: DraftPurchase) =>
		`${p.amount}|${p.split?.splitRevisionId ?? ""}`;
	const drifted = Object.entries(selected).some(([eventId, seen]) => {
		const now = purchases.find((p) => p.eventId === eventId);
		return now ? seenAs(now) !== seen : !hasNextPage;
	});
	const ready =
		!invalid &&
		!missing &&
		!changed &&
		!drifted &&
		!selectionMissing &&
		components.length > 0;
	const patch = (id: number, change: Partial<Adjustment>) =>
		setAdjustments((list) =>
			list.map((a) => (a.id === id ? { ...a, ...change } : a)),
		);

	return (
		<form
			style={column}
			onChange={onTouched}
			onSubmit={(e) => {
				e.preventDefault();
				onTouched();
				if (!ready || difference !== 0n || locked) return;
				save.mutate({
					body: {
						statementRevisionId,
						components,
						...(baseRevision === null
							? {}
							: { expectedRevisionNo: baseRevision }),
					},
					key: crypto.randomUUID(),
				});
			}}
		>
			<fieldset
				disabled={locked}
				style={{ ...column, border: "none", padding: 0, margin: 0 }}
			>
				<legend className="font-semibold">
					Kartın harcamaları, yeniden eskiye (bu ekstreye ait olanları seçin)
				</legend>
				<p className="text-sm text-secondary">
					İade edilen harcama da bu ekstredeyse tutarını iade kadar düşük yazın.
					Daha eski bir ekstredeyse iade satırını düzeltme olarak ekleyin.
				</p>
				{purchases.length === 0 ? (
					<p className="text-muted text-sm">
						Bu kartta seçilebilecek harcama yok. Ücret veya düzeltme satırı
						ekleyebilirsiniz.
					</p>
				) : null}
				{purchases.map((p) => {
					const open = p.eventId in selected;
					return (
						<div key={p.eventId} style={column}>
							<label className="flex gap-2">
								<input
									type="checkbox"
									checked={open}
									onChange={() =>
										setSelected((now) => {
											const next = { ...now };
											if (open) delete next[p.eventId];
											else next[p.eventId] = seenAs(p);
											return next;
										})
									}
								/>
								<span>
									{purchaseName(p)} · {formatMoneyToTry(p.amount)}
								</span>
							</label>
							{p.usedInStatements.length > 0 ? (
								<p className="text-sm text-secondary">
									Bu harcama {p.usedInStatements.join(", ")} ekstresinde de
									kullanılmış. Ekstrelerdeki toplam, harcama tutarını aşamaz.
									Kalan: {formatMoneyToTry(p.remainingAmount)}
								</p>
							) : null}
							{open
								? purchaseFields(p).map((field) => {
										const free = fill(p, field, amounts);
										const reasonId = `recon-reason-${field.id}`;
										return (
											<div
												key={field.id}
												className="flex flex-wrap items-end gap-2"
											>
												<div className="form-group">
													<label htmlFor={`recon-${field.id}`}>
														{purchaseName(p)} – {field.label} (
														{formatMoneyToTry(field.full)})
													</label>
													<input
														id={`recon-${field.id}`}
														type="text"
														inputMode="decimal"
														className="form-control"
														value={amounts[field.id] ?? ""}
														onChange={(e) =>
															setAmounts((m) => ({
																...m,
																[field.id]: e.target.value,
															}))
														}
													/>
												</div>
												<button
													type="button"
													className="btn btn-sm btn-secondary"
													disabled={free.cents === 0n}
													aria-describedby={free.reason ? reasonId : undefined}
													onClick={() =>
														setAmounts((m) => ({
															...m,
															[field.id]: formatCentsToCanonical(
																free.cents,
															).replace(".", ","),
														}))
													}
												>
													Tamamını yaz
												</button>
												{free.reason ? (
													<p id={reasonId} className="text-sm text-secondary">
														{free.reason}
													</p>
												) : null}
											</div>
										);
									})
								: null}
						</div>
					);
				})}

				{draft.isError ? (
					<div className="error-alert" role="alert">
						<span>{READ_ERROR}</span>
						<button
							type="button"
							className="btn btn-sm btn-secondary"
							onClick={() =>
								void (isFetchNextPageError ? fetchNextPage() : draft.refetch())
							}
						>
							Yeniden Dene
						</button>
					</div>
				) : null}
				{hasNextPage ? (
					<button
						type="button"
						className="btn btn-sm btn-secondary"
						disabled={isFetching}
						onClick={() => void fetchNextPage()}
					>
						Daha eski harcamaları göster
					</button>
				) : null}

				{adjustments.map((a, i) => (
					<div key={a.id} className="flex flex-wrap items-end gap-2">
						<div className="form-group">
							<label htmlFor={`adj-kind-${a.id}`}>Düzeltme {i + 1} türü</label>
							<select
								id={`adj-kind-${a.id}`}
								className="form-control"
								value={a.kind}
								onChange={(e) =>
									patch(a.id, {
										kind: e.target.value as AdjustmentKind | "",
									})
								}
							>
								<option value="" disabled>
									Seçin
								</option>
								{Object.entries(KIND_LABEL).map(([value, label]) => (
									<option key={value} value={value}>
										{label}
									</option>
								))}
							</select>
						</div>
						<div className="form-group">
							<label htmlFor={`adj-amount-${a.id}`}>
								Düzeltme {i + 1} tutarı
							</label>
							<input
								id={`adj-amount-${a.id}`}
								type="text"
								inputMode="decimal"
								className="form-control"
								value={a.amount}
								onChange={(e) => patch(a.id, { amount: e.target.value })}
							/>
						</div>
						{people.data?.length ? (
							<div className="form-group">
								<label htmlFor={`adj-owner-${a.id}`}>
									Düzeltme {i + 1} kime ait
								</label>
								<select
									id={`adj-owner-${a.id}`}
									className="form-control"
									value={a.personId}
									onChange={(e) => patch(a.id, { personId: e.target.value })}
								>
									<option value="">Bana ait</option>
									{people.data.map((person) => (
										<option key={person.personId} value={person.personId}>
											{person.displayName}
										</option>
									))}
								</select>
							</div>
						) : null}
						<button
							type="button"
							className="btn btn-sm btn-secondary"
							onClick={() =>
								setAdjustments((list) => list.filter((x) => x.id !== a.id))
							}
						>
							Düzeltme {i + 1} satırını sil
						</button>
					</div>
				))}
				<button
					type="button"
					className="btn btn-sm btn-secondary"
					onClick={() =>
						setAdjustments((list) => [
							...list,
							{
								id: (list.at(-1)?.id ?? 0) + 1,
								amount: "",
								kind: "",
								personId: "",
							},
						])
					}
				>
					Ücret veya düzeltme ekle
				</button>
			</fieldset>

			<p data-testid="reconciliation-remaining" aria-live="polite">
				Ekstre {formatMoneyToTry(statementAmount)} · Kalan fark{" "}
				{formatCentsToTry(difference)}
			</p>
			{changed ? (
				<div
					className="warning-alert"
					role="alert"
					data-testid="reconciliation-changed"
				>
					<span>
						Siz düzenlerken bu mutabakat kaydedilmiş (başka bir yerden veya
						önceki isteğinizle). Yukarıdaki güncel kaydı kontrol edin.
					</span>
					<button
						type="button"
						className="btn btn-sm btn-secondary"
						disabled={locked}
						onClick={() => {
							setBaseRevision(revisionNo);
							save.reset();
						}}
					>
						Yeni kaydın üzerine yaz
					</button>
				</div>
			) : null}
			{drifted ? (
				<div
					className="warning-alert"
					role="alert"
					data-testid="reconciliation-drift"
				>
					<span>
						Seçtiğiniz bir harcama veya bölüşümü değişmiş. Satırları kontrol
						edip onaylayın.
					</span>
					<button
						type="button"
						className="btn btn-sm btn-secondary"
						onClick={() =>
							setSelected((now) =>
								Object.fromEntries(
									purchases
										.filter((p) => p.eventId in now)
										.map((p) => [p.eventId, seenAs(p)]),
								),
							)
						}
					>
						Listeyi onayla
					</button>
				</div>
			) : null}
			{invalid ? (
				<div className="error-alert" role="alert">
					Bir tutar geçersiz. Örnek biçim: 1.250,50
				</div>
			) : null}
			<button
				type="submit"
				className="btn btn-primary"
				disabled={!ready || difference !== 0n || locked}
				data-testid="reconciliation-save"
			>
				Mutabakatı kaydet
			</button>

			{uncertain ? (
				<div className="warning-alert" role="alert">
					<span>
						İsteğin sonucu alınamadı. Aynı isteği güvenle yeniden
						gönderebilirsiniz.
					</span>
					<button
						type="button"
						className="btn btn-sm btn-secondary"
						disabled={save.isPending}
						onClick={() => save.mutate(uncertain)}
						data-testid="reconciliation-retry"
					>
						Yeniden Dene
					</button>
					<button
						type="button"
						className="btn btn-sm btn-secondary"
						disabled={save.isPending}
						onClick={() => {
							setUncertain(null);
							save.reset();
							// Read what the server holds before a new request.
							void queryClient.invalidateQueries({
								queryKey: statusKey(cardId, statementId),
							});
							void draft.refetch();
						}}
					>
						Vazgeç
					</button>
				</div>
			) : save.isError ? (
				<div
					className="error-alert"
					role="alert"
					data-testid="reconciliation-error"
				>
					{saveErrorText(save.error)} Güncel bilgileri kontrol edip tekrar
					deneyin.
					{save.error instanceof ApiError &&
					save.error.code ===
						"CREDIT_CARD_STATEMENT_RECONCILIATION_OVERALLOCATED"
						? purchases
								.filter(
									(p) => p.eventId in selected && p.usedInStatements.length,
								)
								.map((p) => (
									<div key={p.eventId}>
										{purchaseName(p)}: {p.usedInStatements.join(", ")}{" "}
										ekstresinde kullanılmış.
									</div>
								))
						: null}
				</div>
			) : null}
		</form>
	);
}

function Summary({ view }: { view: ReconciliationView }) {
	const external = Object.values(view.externalAmountsByPerson).reduce(
		(sum, amount) => sum + parseMoneyToCents(amount),
		0n,
	);
	return (
		<dl data-testid="reconciliation-summary">
			<dt>Benim payım</dt>
			<dd>{formatMoneyToTry(view.personalAmount)}</dd>
			<dt>Başkalarının payı</dt>
			<dd>{formatCentsToTry(external)}</dd>
			<dt>Satır sayısı</dt>
			<dd>{view.components.length}</dd>
		</dl>
	);
}

export function ReconciliationPanel({
	cardId,
	statementId,
}: {
	cardId: string;
	statementId: string;
}) {
	const current = useReconciliation(cardId, statementId);
	const [editing, setEditing] = useState(false);
	// Bumped on success, so the next edit starts from the stored record.
	const [saves, setSaves] = useState(0);
	const status = current.data?.status;
	const showForm =
		status === "NONE" ||
		status === "STALE" ||
		status === "UNSEALED" ||
		(status === "RECONCILED" && editing);

	return (
		<section
			className="card"
			style={{ ...column, padding: "1.5rem" }}
			aria-label="Ekstre mutabakatı"
			data-testid="reconciliation-panel"
		>
			<h2 className="text-lg font-semibold">Ekstre mutabakatı</h2>
			<p className="text-sm text-secondary">
				Ekstre tutarının hangi harcama ve ücretlerden oluştuğunu kaydedin. Bütçe
				raporu, ödemenin tarih ve saatinden önce kaydedilmiş mutabakatı
				kullanır; sonradan yapılan mutabakat o raporu değiştirmez. Bu işlem
				ödeme yapmaz.
			</p>
			{current.isError && current.data ? (
				<div
					className="warning-alert"
					role="alert"
					data-testid="reconciliation-stale-read"
				>
					Güncel durum okunamadı; aşağıdaki bilgiler eski olabilir.
				</div>
			) : null}
			{current.isError && !current.data ? (
				<div
					className="error-alert"
					role="alert"
					data-testid="reconciliation-load-error"
				>
					<span>{READ_ERROR}</span>
					<button
						type="button"
						className="btn btn-sm btn-secondary"
						onClick={() => void current.refetch()}
					>
						Yeniden Dene
					</button>
				</div>
			) : !current.data ? (
				<p className="text-muted text-sm">Yükleniyor...</p>
			) : (
				<>
					<p>
						Durum:{" "}
						<strong data-testid="reconciliation-status">
							{STATUS_LABEL[current.data.status]}
						</strong>
					</p>
					{saves > 0 &&
					!editing &&
					(status === "RECONCILED" || current.isError) ? (
						<p role="status" data-testid="reconciliation-saved">
							Mutabakat kaydedildi.
						</p>
					) : null}
					{status === "STALE" ? (
						<p className="text-sm">
							Ekstre tutarı, bir harcama veya bölüşüm sonradan değişmiş.
							Satırları yeniden girip kaydedin.
						</p>
					) : null}
					{status === "VOIDED" ? (
						<p className="text-sm">
							İptal edilmiş mutabakat bu ekstre için yeniden yapılamaz.
						</p>
					) : null}
					{status === "RECONCILED" ? (
						<>
							<Summary view={current.data} />
							{!editing ? (
								<button
									type="button"
									className="btn btn-sm btn-secondary"
									onClick={() => setEditing(true)}
								>
									Yeniden düzenle
								</button>
							) : null}
						</>
					) : null}
					{showForm ? (
						<ReconciliationForm
							cardId={cardId}
							statementId={statementId}
							revisionNo={current.data.revisionNo}
							key={saves}
							onTouched={() => setEditing(true)}
							onSaved={() => {
								setEditing(false);
								setSaves((n) => n + 1);
							}}
						/>
					) : null}
				</>
			)}
		</section>
	);
}
