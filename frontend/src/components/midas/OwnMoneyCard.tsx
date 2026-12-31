/**
 * What an account held at the start, and moves between own accounts. Without
 * these records the balances are wrong; neither is income or spending.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import {
	fetchOwnMoney,
	type OwnMoneyEntry,
	type OwnMoneyFields,
	recordOwnMoney,
	voidOwnMoney,
} from "../../api/own-money-api";
import { getIstanbulCalendarDate } from "../../lib/istanbul-date";
import { formatMoneyToTry, normalizeTurkishMoneyInput } from "../../lib/money";
import { useExclusiveWrite } from "../../lib/use-exclusive-write";
import {
	MoneyAccountSelect,
	useMoneyAccounts,
} from "../common/MoneyAccountSelect";
import { WriteStatus } from "../common/WriteStatus";

const today = () => getIstanbulCalendarDate().dateString;

export function OwnMoneyCard() {
	const client = useQueryClient();
	const list = useQuery({ queryKey: ["own-money"], queryFn: fetchOwnMoney });
	const accounts = useMoneyAccounts();
	const [kind, setKind] = useState<OwnMoneyFields["kind"]>("TRANSFER");
	const [from, setFrom] = useState("");
	const [to, setTo] = useState("");
	const [day, setDay] = useState(today);
	const [amount, setAmount] = useState("");
	const [undoing, setUndoing] = useState<string | null>(null);
	const write = useExclusiveWrite({
		refresh: () =>
			client.invalidateQueries({
				predicate: (query) =>
					/own-money|dashboard|cash-flow|midas|ledger|transactions|month-close/.test(
						String(query.queryKey[0]),
					),
			}),
		reread: () => list.refetch(),
		reset: () => setUndoing(null),
	});
	const transfer = kind === "TRANSFER";

	function submit(event: FormEvent) {
		event.preventDefault();
		const startedEmpty = !transfer && /^0+([.,]0{1,2})?$/.test(amount.trim());
		const money = startedEmpty
			? { valid: true, canonical: "0.00", error: undefined }
			: normalizeTurkishMoneyInput(amount);
		if (!money.valid || !money.canonical) {
			write.setError(money.error ?? "Geçersiz tutar");
			return;
		}
		if (!from || (transfer && (!to || to === from))) {
			write.setError(transfer ? "İki farklı hesap seçin." : "Hesap seçin.");
			return;
		}
		const body = {
			kind,
			accountId: from,
			...(transfer && { toAccountId: to }),
			occurredOn: day,
			amount: money.canonical,
		};
		const key = crypto.randomUUID();
		void write.run({
			send: () => recordOwnMoney(body, key),
			done: () => setAmount(""),
		});
	}

	const nameOf = (id: string | null) =>
		accounts.items.find((a) => a.accountId === id)?.name ?? "Hesap";
	const titleOf = (entry: OwnMoneyEntry) =>
		entry.kind === "OPENING"
			? `${entry.occurredOn} Açılış bakiyesi, ${nameOf(entry.accountId)}`
			: `${entry.occurredOn} ${nameOf(entry.accountId)} → ${nameOf(entry.toAccountId)}`;

	return (
		<section className="card mt-6" aria-labelledby="own-money">
			<h2 id="own-money">Hesaplarım arası kayıt</h2>
			<p>
				Bir hesabın başlangıç bakiyesini veya hesaplarınız arasındaki aktarmayı
				yazın. İkisi de gelir veya harcama sayılmaz.
			</p>
			<form onSubmit={submit} noValidate>
				<fieldset disabled={write.locked} style={{ border: 0, padding: 0 }}>
					<div className="form-group">
						<label className="form-label" htmlFor="own-kind">
							Kayıt türü
						</label>
						<select
							id="own-kind"
							className="form-input"
							value={kind}
							onChange={(e) => setKind(e.target.value as typeof kind)}
						>
							<option value="TRANSFER">Hesaplarım arası aktarma</option>
							<option value="OPENING">Açılış bakiyesi</option>
						</select>
					</div>
					<MoneyAccountSelect
						id="own-from"
						label={transfer ? "Hangi hesaptan" : "Hangi hesap"}
						value={from}
						onChange={setFrom}
					/>
					{transfer && (
						<MoneyAccountSelect
							id="own-to"
							label="Hangi hesaba"
							value={to}
							onChange={setTo}
						/>
					)}
					<div className="form-group">
						<label className="form-label" htmlFor="own-day">
							Tarih
						</label>
						<input
							id="own-day"
							type="date"
							className="form-input"
							max={today()}
							value={day}
							onChange={(e) => setDay(e.target.value)}
						/>
					</div>
					<div className="form-group">
						<label className="form-label" htmlFor="own-amount">
							{transfer ? "Tutar (TL)" : "Gün başındaki bakiye (TL)"}
						</label>
						<input
							id="own-amount"
							inputMode="decimal"
							className="form-input"
							value={amount}
							onChange={(e) => setAmount(e.target.value)}
						/>
					</div>
					<button type="submit" className="btn btn-primary">
						Kaydet
					</button>
				</fieldset>
			</form>
			<WriteStatus write={write} />
			{list.isError && <p role="alert">Kayıtlar yüklenemedi.</p>}
			<ul>
				{list.data?.items.map((entry) => {
					const title = titleOf(entry);
					return (
						<li key={entry.id}>
							{title}: {formatMoneyToTry(entry.amount)}{" "}
							{undoing === entry.id ? (
								<button
									type="button"
									className="btn btn-sm btn-danger"
									disabled={write.locked}
									onClick={() => {
										const key = crypto.randomUUID();
										void write.run({
											send: () => voidOwnMoney(entry.id, entry.revisionNo, key),
											done: () => setUndoing(null),
										});
									}}
								>
									Evet, geri al
								</button>
							) : (
								<button
									type="button"
									className="btn btn-sm btn-secondary"
									aria-label={`Geri al: ${title}`}
									disabled={write.locked}
									onClick={() => setUndoing(entry.id)}
								>
									Geri al
								</button>
							)}
						</li>
					);
				})}
			</ul>
		</section>
	);
}
