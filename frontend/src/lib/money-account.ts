/**
 * The owner's own bank or cash account. The ledger has other ASSET accounts:
 * what a person owes, and money sent to investments.
 */
export const isMoneyAccount = (account: {
	code: string;
	accountType: string;
	normalBalance: string;
	currency: string;
	archived: boolean;
}) =>
	account.accountType === "ASSET" &&
	account.normalBalance === "DEBIT" &&
	account.code.startsWith("USR_") &&
	account.currency === "TRY" &&
	!account.archived;
