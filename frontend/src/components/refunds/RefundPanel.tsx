/**
 * Money that came back from a purchase. The purchase stays; the refund lowers
 * the card debt or raises an account on its own day, and it is not income.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import "../../api/domain-errors";
import {
	fetchRefunds,
	type PurchaseRefunds,
	type RefundFields,
	recordRefund,
	voidRefund,
} from "../../api/refund-api";
import { getIstanbulCalendarDate } from "../../lib/istanbul-date";
import { formatMoneyToTry, normalizeTurkishMoneyInput } from "../../lib/money";
import { useExclusiveWrite } from "../../lib/use-exclusive-write";
import { MoneyAccountSelect } from "../common/MoneyAccountSelect";
import { WriteStatus } from "../common/WriteStatus";

const today = () => getIstanbulCalendarDate().dateString;
const day = (iso: string) => iso.split("-").reverse().join(".");

export function RefundPanel({
	purchaseKind,
	purchaseId,
	names = {},
}: {
	purchaseKind: RefundFields["purchaseKind"];
	purchaseId: string;
	/** Of the people who share the purchase, by person. */
	names?: Record<string, string>;
}) {
	const client = useQueryClient();
	const list = useQuery({
		queryKey: ["refunds", purchaseId],
		queryFn: () => fetchRefunds(purchaseKind, purchaseId),
	});
	const [amount, setAmount] = useState("");
	const [occurredOn, setOccurredOn] = useState(today);
	const [toAccount, setToAccount] = useState(purchaseKind === "MANUAL");
	const [accountId, setAccountId] = useState("");
	const [own, setOwn] = useState(false);
	const [shares, setShares] = useState<Record<string, string>>({});
	const [undoing, setUndoing] = useState<string | null>(null);
	const write = useExclusiveWrite({
		// Card, accounts, people, budget and reports all read refunds.
		refresh: () => client.invalidateQueries(),
		reread: () => list.refetch(),
		reset: () => setUndoing(null),
	});

	const data = list.data;
	if (!data) {
		return list.isError ? <p role="alert">İadeler okunamadı.</p> : null;
	}
	const nameOf = (personId: string) => names[personId] ?? "Kişi";

	function submit(event: FormEvent) {
		event.preventDefault();
		const money = normalizeTurkishMoneyInput(amount);
		if (!money.valid || !money.canonical) {
			write.setError(money.error ?? "Geçersiz tutar");
			return;
		}
		if (toAccount && !accountId) {
			write.setError("Hesap seçin.");
			return;
		}
		const parts: NonNullable<RefundFields["shares"]> = [];
		for (const { personId } of own ? (data?.people ?? []) : []) {
			const text = shares[personId]?.trim();
			if (!text) continue;
			const part = normalizeTurkishMoneyInput(text);
			if (!part.valid || !part.canonical) {
				write.setError(`${nameOf(personId)}: ${part.error ?? "Geçersiz"}`);
				return;
			}
			parts.push({ personId, amount: part.canonical });
		}
		const body = {
			purchaseKind,
			purchaseId,
			amount: money.canonical,
			...(toAccount && { accountId }),
			occurredOn,
			...(own && { shares: parts }),
		};
		const key = crypto.randomUUID();
		void write.run({
			send: () => recordRefund(body, key),
			done: () => {
				setAmount("");
				setShares({});
			},
		});
	}

	return (
		<section className="card mt-6" aria-labelledby="refunds">
			<h3 id="refunds">İadeler</h3>
			<p>
				Paranız geri geldiyse harcamayı silmeyin, iadeyi buraya yazın. İade
				geldiği günün kaydıdır: geldiği ayın harcamasını azaltır, gelir
				sayılmaz; harcamanın yapıldığı ay değişmez.
			</p>
			{data.refunds.length > 0 && <Totals data={data} />}
			<ul>
				{data.refunds.map((r) => {
					const title = `${day(r.occurredOn)} tarihli ${formatMoneyToTry(r.amount)} iade`;
					return (
						<li key={r.id}>
							{day(r.occurredOn)} · {formatMoneyToTry(r.amount)} ·{" "}
							{r.accountId ? "hesaba geldi" : "karta geri geldi"}{" "}
							<button
								type="button"
								className="btn btn-sm btn-secondary"
								aria-label={undoing === r.id ? undefined : `Geri al: ${title}`}
								disabled={write.locked}
								onClick={() => setUndoing(undoing === r.id ? null : r.id)}
							>
								{undoing === r.id ? "Vazgeç" : "Geri al"}
							</button>{" "}
							{undoing === r.id && (
								<button
									type="button"
									className="btn btn-sm btn-danger"
									disabled={write.locked}
									onClick={() => {
										const key = crypto.randomUUID();
										void write.run({
											send: () => voidRefund(r.id, r.revisionNo, key),
											done: () => setUndoing(null),
										});
									}}
								>
									Evet, iadeyi geri al
								</button>
							)}
							{r.people.length > 0 && (
								<ul>
									{r.people.map((p) => (
										<li key={p.personId}>
											{`${nameOf(p.personId)} ${formatMoneyToTry(p.amount)}${
												p.owed === "0.00"
													? " (sana olan borcundan düşüldü)"
													: p.owed === p.amount
														? "; payını ödemişti, ona borçlusun"
														: `; ${formatMoneyToTry(p.owed)} kısmını ödemişti, ona borçlusun; kalanı sana olan borcundan düşüldü`
											}`}
										</li>
									))}
								</ul>
							)}
						</li>
					);
				})}
			</ul>
			{data.net !== "0.00" && (
				<form onSubmit={submit} noValidate>
					<fieldset disabled={write.locked} style={{ border: 0, padding: 0 }}>
						<div className="form-group">
							<label className="form-label" htmlFor="refund-amount">
								İade tutarı (TL)
							</label>
							<input
								id="refund-amount"
								inputMode="decimal"
								className="form-input"
								aria-describedby="refund-left"
								value={amount}
								onChange={(e) => setAmount(e.target.value)}
							/>
							<p id="refund-left" className="form-hint">
								En çok {formatMoneyToTry(data.net)}.
							</p>
						</div>
						<div className="form-group">
							<label className="form-label" htmlFor="refund-day">
								İadenin geldiği gün
							</label>
							<input
								id="refund-day"
								type="date"
								className="form-input"
								aria-describedby={
									purchaseKind === "CARD" ? "refund-day-help" : undefined
								}
								min={data.purchasedOn}
								max={today()}
								value={occurredOn}
								onChange={(e) => setOccurredOn(e.target.value)}
							/>
							{purchaseKind === "CARD" && (
								<small id="refund-day-help" className="form-help">
									Karta geldiyse ekstredeki tarihi yazın.
								</small>
							)}
						</div>
						{purchaseKind === "CARD" && (
							<div className="form-group">
								<label className="form-label" htmlFor="refund-to">
									İade nereye geldi?
								</label>
								<select
									id="refund-to"
									className="form-input"
									value={toAccount ? "ACCOUNT" : "CARD"}
									onChange={(e) => setToAccount(e.target.value === "ACCOUNT")}
								>
									<option value="CARD">Karta (kart borcu azalır)</option>
									<option value="ACCOUNT">Nakit veya banka hesabına</option>
								</select>
							</div>
						)}
						{toAccount && (
							<MoneyAccountSelect
								id="refund-account"
								label="Hangi hesaba"
								value={accountId}
								onChange={setAccountId}
							/>
						)}
						{data.people.length > 0 && (
							<>
								<label>
									<input
										type="checkbox"
										checked={own}
										onChange={(e) => setOwn(e.target.checked)}
									/>{" "}
									Payları kendim yazacağım
								</label>
								<p className="form-hint">
									{own
										? "Yazılmayan tutar senin payından iade sayılır."
										: "Herkesin payı aynı oranda azalır."}
								</p>
								{own &&
									data.people.map(({ personId, left }) => (
										<div className="form-group" key={personId}>
											<label
												className="form-label"
												htmlFor={`refund-${personId}`}
											>
												{nameOf(personId)} payı (TL)
											</label>
											<input
												id={`refund-${personId}`}
												inputMode="decimal"
												className="form-input"
												placeholder={`en çok ${formatMoneyToTry(left)}`}
												value={shares[personId] ?? ""}
												onChange={(e) =>
													setShares({ ...shares, [personId]: e.target.value })
												}
											/>
										</div>
									))}
							</>
						)}
						<button type="submit" className="btn btn-primary">
							İadeyi kaydet
						</button>
					</fieldset>
				</form>
			)}
			<WriteStatus write={write} />
		</section>
	);
}

function Totals({ data }: { data: PurchaseRefunds }) {
	const rows = [
		["Harcama", data.gross],
		["İade edilen", data.refunded],
		["İadeden sonra", data.net],
		...(data.people.length > 0
			? [["Senin payın, iadeden sonra", data.netUserShare]]
			: []),
	] as [string, string][];
	return (
		<div data-testid="refund-totals">
			{rows.map(([label, value]) => (
				<p key={label}>
					{label}: <strong>{formatMoneyToTry(value)}</strong>
				</p>
			))}
		</div>
	);
}
