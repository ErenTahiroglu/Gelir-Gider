import { useQuery } from "@tanstack/react-query";
import { fetchAllLedgerAccounts } from "../../api/manual-expenses-api";
import { isMoneyAccount } from "../../lib/money-account";
import { NewMoneyAccount } from "./NewMoneyAccount";

/** The owner's own asset accounts, by name. */
export function useMoneyAccounts() {
	const accounts = useQuery({
		queryKey: ["ledger-accounts", "all"],
		queryFn: () => fetchAllLedgerAccounts(),
	});
	return {
		isError: accounts.isError,
		items: (accounts.data ?? []).filter(isMoneyAccount),
	};
}

export function MoneyAccountSelect({
	id,
	label,
	value,
	onChange,
}: {
	id: string;
	label: string;
	value: string;
	onChange: (value: string) => void;
}) {
	const accounts = useMoneyAccounts();
	return (
		<div className="form-group">
			<label className="form-label" htmlFor={id}>
				{label}
			</label>
			<select
				id={id}
				className="form-input"
				value={value}
				onChange={(e) => onChange(e.target.value)}
			>
				<option value="">Seçin</option>
				{accounts.items.map((a) => (
					<option key={a.accountId} value={a.accountId}>
						{a.name}
					</option>
				))}
			</select>
			<NewMoneyAccount onCreated={onChange} />
			{accounts.isError && <p role="alert">Hesaplar yüklenemedi.</p>}
		</div>
	);
}
