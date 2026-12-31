/**
 * Money that belongs to the family (DEC-3P): what another person pays back
 * for a purchase of the family, and what the owner passes on.
 */
import { useState } from "react";
import {
	type FamilyMoneyEntry,
	recordFamilyMoney,
	voidFamilyMoney,
} from "../../api/family-api";
import { getIstanbulCalendarDate } from "../../lib/istanbul-date";
import { formatMoneyToTry, normalizeTurkishMoneyInput } from "../../lib/money";
import type { useExclusiveWrite } from "../../lib/use-exclusive-write";
import { MoneyAccountSelect } from "../common/MoneyAccountSelect";

type Write = ReturnType<typeof useExclusiveWrite>;

export interface MoneyTarget {
	consumptionId: string;
	label: string;
	/** The open part of the purchase. */
	amount: string;
}

const today = () => getIstanbulCalendarDate().dateString;

/** Day and amount, the same for both kinds. */
function useDayAndAmount(amount: string) {
	const [day, setDay] = useState(today);
	const [text, setText] = useState(amount.replace(".", ","));
	const fields = (prefix: string, dayLabel: string, amountLabel: string) => (
		<>
			<div className="form-group">
				<label className="form-label" htmlFor={`${prefix}-day`}>
					{dayLabel}
				</label>
				<input
					id={`${prefix}-day`}
					type="date"
					className="form-input"
					max={today()}
					value={day}
					onChange={(e) => setDay(e.target.value)}
				/>
			</div>
			<div className="form-group">
				<label className="form-label" htmlFor={`${prefix}-amount`}>
					{amountLabel}
				</label>
				<input
					id={`${prefix}-amount`}
					inputMode="decimal"
					className="form-input"
					value={text}
					onChange={(e) => setText(e.target.value)}
				/>
			</div>
		</>
	);
	return { day, money: normalizeTurkishMoneyInput(text), fields };
}

export function RepaymentForm({
	target,
	write,
	done,
}: {
	target: MoneyTarget;
	write: Write;
	done: () => void;
}) {
	const { day, money, fields } = useDayAndAmount(target.amount);
	const [route, setRoute] = useState<"DIRECT_TO_FAMILY" | "VIA_OWNER">(
		"DIRECT_TO_FAMILY",
	);
	const [accountId, setAccountId] = useState("");

	function submit(event: React.FormEvent) {
		event.preventDefault();
		if (!money.valid || !money.canonical) {
			write.setError(money.error ?? "Geçersiz tutar");
			return;
		}
		if (route === "VIA_OWNER" && !accountId) {
			write.setError("Hesap seçin.");
			return;
		}
		const body = {
			kind: "REPAYMENT" as const,
			consumptionId: target.consumptionId,
			route,
			occurredOn: day,
			amount: money.canonical,
			...(route === "VIA_OWNER" && { assetAccountId: accountId }),
		};
		const key = crypto.randomUUID();
		void write.run({ send: () => recordFamilyMoney(body, key), done });
	}

	return (
		<form onSubmit={submit} noValidate>
			<fieldset disabled={write.locked} style={{ border: 0, padding: 0 }}>
				<h2>Geri ödeme: {target.label}</h2>
				{fields("repay", "Geri ödeme tarihi", "Geri ödenen tutar (TL)")}
				<div className="form-group">
					<label className="form-label" htmlFor="repay-route">
						Nasıl ödendi
					</label>
					<select
						id="repay-route"
						className="form-input"
						value={route}
						onChange={(e) => setRoute(e.target.value as typeof route)}
					>
						<option value="DIRECT_TO_FAMILY">Doğrudan aileme</option>
						<option value="VIA_OWNER">Bana; aileme vereceğim</option>
					</select>
				</div>
				{route === "VIA_OWNER" && (
					<MoneyAccountSelect
						id="repay-account"
						label="Hangi hesaba geldi"
						value={accountId}
						onChange={setAccountId}
					/>
				)}
				<button type="submit" className="btn btn-primary">
					Geri ödemeyi kaydet
				</button>{" "}
				<button type="button" className="btn btn-secondary" onClick={done}>
					Vazgeç
				</button>
			</fieldset>
		</form>
	);
}

function HandoverForm({
	held,
	write,
	done,
}: {
	held: string;
	write: Write;
	done: () => void;
}) {
	const { day, money, fields } = useDayAndAmount(held);
	const [accountId, setAccountId] = useState("");

	function submit(event: React.FormEvent) {
		event.preventDefault();
		if (!money.valid || !money.canonical) {
			write.setError(money.error ?? "Geçersiz tutar");
			return;
		}
		if (!accountId) {
			write.setError("Hesap seçin.");
			return;
		}
		const body = {
			kind: "HANDOVER" as const,
			occurredOn: day,
			amount: money.canonical,
			assetAccountId: accountId,
		};
		const key = crypto.randomUUID();
		void write.run({ send: () => recordFamilyMoney(body, key), done });
	}

	return (
		<form onSubmit={submit} noValidate>
			<fieldset disabled={write.locked} style={{ border: 0, padding: 0 }}>
				{fields("handover", "Verdiğim tarih", "Verdiğim tutar (TL)")}
				<MoneyAccountSelect
					id="handover-account"
					label="Hangi hesaptan verildi"
					value={accountId}
					onChange={setAccountId}
				/>
				<button type="submit" className="btn btn-primary">
					Kaydı tamamla
				</button>{" "}
				<button type="button" className="btn btn-secondary" onClick={done}>
					Vazgeç
				</button>
			</fieldset>
		</form>
	);
}

const TITLE = (entry: FamilyMoneyEntry) =>
	entry.kind === "HANDOVER"
		? "Aileme verdim"
		: entry.route === "VIA_OWNER"
			? "Bana ödendi"
			: "Doğrudan aileme ödendi";

export function FamilyMoneyEntries({
	entries,
	held,
	write,
}: {
	entries: FamilyMoneyEntry[];
	held: string;
	write: Write;
}) {
	const [giving, setGiving] = useState(false);
	const [undoing, setUndoing] = useState<string | null>(null);
	const finish = () => {
		setGiving(false);
		setUndoing(null);
	};
	return (
		<section aria-labelledby="family-money">
			<h2 id="family-money">Geri ödemeler</h2>
			<p>
				Aileye ait, sizde duran para: {formatMoneyToTry(held)}. Bu tutar serbest
				paranızdan düşülür.
			</p>
			{Number(held) > 0 && !giving && (
				<button
					type="button"
					className="btn btn-secondary"
					disabled={write.locked}
					onClick={() => setGiving(true)}
				>
					Aileye verdiğimi kaydet
				</button>
			)}
			{giving && <HandoverForm held={held} write={write} done={finish} />}
			<ul>
				{entries.map((entry) => {
					const label = `${entry.occurredOn} ${TITLE(entry)}`;
					return (
						<li key={entry.entryId}>
							{label}: {formatMoneyToTry(entry.amount)}{" "}
							{undoing === entry.entryId ? (
								<button
									type="button"
									className="btn btn-sm btn-danger"
									disabled={write.locked}
									onClick={() => {
										const key = crypto.randomUUID();
										void write.run({
											send: () =>
												voidFamilyMoney(entry.entryId, entry.revisionNo, key),
											done: finish,
										});
									}}
								>
									Evet, geri al
								</button>
							) : (
								<button
									type="button"
									className="btn btn-sm btn-secondary"
									aria-label={`Geri al: ${label}`}
									disabled={write.locked}
									onClick={() => setUndoing(entry.entryId)}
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
