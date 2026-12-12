import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import {
	ApiError,
	getApiErrorMessage,
	isNetworkUncertainError,
} from "../../api/errors";
import {
	createEmergencyFundBucket,
	fetchBasicLiving,
	type SaveBasicLivingBody,
	saveBasicLiving,
} from "../../api/setup-api";
import { formatMoneyToTry, normalizeTurkishMoneyInput } from "../../lib/money";
import { MoneyInput } from "../common/MoneyInput";

interface BudgetSetupCardProps {
	midasAccountId: string | null;
	hasEmergencyBucket: boolean;
}

interface SaveAttempt {
	body: SaveBasicLivingBody;
	key: string;
}

const QUERY_KEY = ["basic-living"];

// A 5xx can follow a committed write (lost database or edge acknowledgement).
const outcomeUnknown = (err: unknown) =>
	isNetworkUncertainError(err) ||
	(err instanceof ApiError && err.status >= 500);

export function BudgetSetupCard({
	midasAccountId,
	hasEmergencyBucket,
}: BudgetSetupCardProps) {
	const queryClient = useQueryClient();
	const [amount, setAmount] = useState("");
	// The exact request that may or may not have reached the server.
	const [uncertain, setUncertain] = useState<SaveAttempt | null>(null);

	const current = useQuery({
		queryKey: QUERY_KEY,
		queryFn: fetchBasicLiving,
		retry: false,
	});

	const save = useMutation({
		mutationFn: (attempt: SaveAttempt) =>
			saveBasicLiving(attempt.body, attempt.key),
		onSuccess: (data) => {
			setUncertain(null);
			setAmount("");
			// Never replace a newer revision with a replayed older one.
			queryClient.setQueryData<typeof data>(QUERY_KEY, (cached) =>
				(cached?.basicLiving?.revisionNo ?? 0) >
				(data.basicLiving?.revisionNo ?? 0)
					? cached
					: data,
			);
		},
		onError: (err, attempt) => {
			setUncertain(outcomeUnknown(err) ? attempt : null);
		},
		// Whatever happened, show what the server holds now. A replayed retry
		// returns its own revision, which may no longer be the latest.
		onSettled: () => queryClient.invalidateQueries({ queryKey: QUERY_KEY }),
	});

	const bucket = useMutation({
		mutationFn: (accountId: string) => createEmergencyFundBucket(accountId),
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: ["midas-liquidity"] }),
	});

	const parsed = normalizeTurkishMoneyInput(amount);
	const canonical = parsed.valid ? parsed.canonical : undefined;
	const item = current.data?.basicLiving ?? null;

	const submit = (e: FormEvent) => {
		e.preventDefault();
		if (!canonical || !current.data) return;
		save.mutate({
			body: {
				monthlyTargetAmount: canonical,
				expectedRevisionNo: item?.revisionNo ?? null,
			},
			key: crypto.randomUUID(),
		});
	};

	return (
		<section className="card mt-4" data-testid="budget-setup-card">
			<div className="card-header">
				<div>
					<h2 className="card-title text-base">Bütçe Kurulumu</h2>
					<p className="card-subtitle text-xs">
						Yalnızca sizin girdiğiniz bilgiler kaydedilir. Para aktarılmaz ve
						otomatik bütçe hesabı başlatılmaz.
					</p>
				</div>
			</div>
			<div className="card-body">
				<h3 className="text-sm font-medium">Temel yaşam gideri hedefi</h3>
				{current.isPending && (
					<p className="text-muted text-sm">Yükleniyor...</p>
				)}
				{current.isError && (
					<div
						className="alert alert-danger"
						role="alert"
						data-testid="basic-living-load-error"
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
				)}
				{current.data && (
					<>
						{item ? (
							<p className="text-sm" data-testid="basic-living-current">
								Aylık hedef:{" "}
								<strong>{formatMoneyToTry(item.monthlyTargetAmount)}</strong> (
								{item.effectivePeriodMonth.slice(0, 7)} ayından itibaren)
							</p>
						) : current.isError ? null : (
							<p
								className="text-muted text-sm"
								data-testid="basic-living-missing"
							>
								Henüz bir hedef girilmedi.
							</p>
						)}
						<form onSubmit={submit} className="flex flex-col gap-2">
							<label htmlFor="basic-living-amount" className="form-label">
								Aylık temel yaşam gideri (TRY)
							</label>
							<MoneyInput
								id="basic-living-amount"
								value={amount}
								onChange={(_canonical, raw) => setAmount(raw)}
								disabled={save.isPending}
							/>
							<button
								type="submit"
								className="btn btn-primary btn-sm"
								disabled={!canonical || save.isPending}
								data-testid="basic-living-save"
							>
								{item ? "Hedefi Güncelle" : "Hedefi Kaydet"}
							</button>
						</form>
					</>
				)}
				{save.isError && (
					<div className="alert alert-danger" role="alert">
						<span>{getApiErrorMessage(save.error)}</span>
						{uncertain && (
							<button
								type="button"
								className="btn btn-sm btn-secondary"
								disabled={save.isPending}
								onClick={() => save.mutate(uncertain)}
								data-testid="basic-living-retry"
							>
								Aynı İsteği Yeniden Gönder
							</button>
						)}
					</div>
				)}

				<h3 className="text-sm font-medium mt-4">Acil durum fonu</h3>
				{hasEmergencyBucket ? (
					<p className="text-sm" data-testid="emergency-bucket-ready">
						Acil durum havuzu hazır. Normal bütçenin dışında tutulur.
					</p>
				) : midasAccountId ? (
					<button
						type="button"
						className="btn btn-secondary btn-sm"
						disabled={bucket.isPending}
						onClick={() => bucket.mutate(midasAccountId)}
						data-testid="emergency-bucket-create"
					>
						Boş Acil Durum Havuzu Oluştur
					</button>
				) : (
					<p
						className="text-muted text-sm"
						data-testid="emergency-bucket-needs-midas"
					>
						Önce yukarıdan Midas hesabını bağlayın.
					</p>
				)}
				{bucket.isError && !hasEmergencyBucket && (
					<div className="alert alert-danger" role="alert">
						<span>{getApiErrorMessage(bucket.error)}</span>
					</div>
				)}
			</div>
		</section>
	);
}
