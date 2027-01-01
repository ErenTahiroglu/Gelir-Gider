import { and, eq, isNull, ne } from "drizzle-orm";
import type { Database, DatabaseTransaction } from "../db/client";
import { users } from "../db/schema/auth";
import { ledgerAccounts } from "../db/schema/ledger";
import {
	type AccountType,
	archiveLedgerAccountInTransaction,
	deriveNormalBalance,
	type LedgerAccountRecord,
	mapLedgerAccountRow,
} from "./accounts";
import { getLedgerAccountBalanceInTransaction } from "./balances";
import { LedgerError } from "./errors";
import { parseMoneyString } from "./money";

export const PRODUCT_LEDGER_ACCOUNT_PREFIX = "USR_";
/**
 * ASSET accounts that hold no money: what a person owes, and the cost of money
 * sent to investments. No payment may use one.
 */
export const isInternalAccount = (code: string) => /^(PRCV|SYS)_/.test(code);

export const ALLOWED_PRODUCT_ACCOUNT_TYPES = new Set<AccountType>([
	"ASSET",
	"INCOME",
]);

export interface CreateProductLedgerAccountParams {
	db: Database;
	userId: string;
	code: string;
	name: string;
	accountType: AccountType;
}

export interface CreateProductLedgerAccountResult {
	account: LedgerAccountRecord;
	idempotentReplay: boolean;
}

/**
 * Creates a user-owned product ledger account using the dedicated `USR_` prefix.
 * Enforces:
 * - Allowed account types: ASSET (derived normalBalance DEBIT) and INCOME (derived normalBalance CREDIT)
 * - User currency derived from authoritative user base currency
 * - Product alias 1..60 chars, mapped to USR_<ALIAS> (5..64 chars, valid under ^[A-Z][A-Z0-9_]{1,63}$)
 * - Natural-key replay via INSERT ... ON CONFLICT DO NOTHING + safe re-read in transaction
 * - Changed definition on replay throws LEDGER_ACCOUNT_CODE_CONFLICT
 */
export async function createProductLedgerAccount({
	db,
	userId,
	code,
	name,
	accountType,
}: CreateProductLedgerAccountParams): Promise<CreateProductLedgerAccountResult> {
	if (!userId || userId.trim() === "") {
		throw new LedgerError("LEDGER_USER_NOT_FOUND", "User ID is required");
	}

	const trimmedAlias = code?.trim().toUpperCase();
	if (!trimmedAlias || !/^[A-Z0-9_]{1,60}$/.test(trimmedAlias)) {
		throw new LedgerError(
			"LEDGER_INVALID_ENTRY",
			`Invalid product account code alias: "${code}". Must be 1 to 60 alphanumeric/underscore characters.`,
		);
	}

	const storedCode = `${PRODUCT_LEDGER_ACCOUNT_PREFIX}${trimmedAlias}`;

	const trimmedName = name?.trim();
	if (!trimmedName || trimmedName.length < 1 || trimmedName.length > 100) {
		throw new LedgerError(
			"LEDGER_INVALID_ENTRY",
			"Account name must be between 1 and 100 characters",
		);
	}

	if (!ALLOWED_PRODUCT_ACCOUNT_TYPES.has(accountType)) {
		throw new LedgerError(
			"LEDGER_INVALID_ENTRY",
			`Invalid product account type: "${accountType}". Only ASSET and INCOME are permitted.`,
		);
	}

	const normalBalance = deriveNormalBalance(accountType);

	return db.transaction(async (tx) => {
		const [user] = await tx
			.select({ id: users.id, currency: users.currency })
			.from(users)
			.where(eq(users.id, userId))
			.limit(1);

		if (!user) {
			throw new LedgerError("LEDGER_USER_NOT_FOUND", "User does not exist");
		}

		const [inserted] = await tx
			.insert(ledgerAccounts)
			.values({
				userId: user.id,
				code: storedCode,
				name: trimmedName,
				accountType,
				normalBalance,
				currency: user.currency,
			})
			.onConflictDoNothing({
				target: [ledgerAccounts.userId, ledgerAccounts.code],
			})
			.returning();

		if (inserted) {
			if (accountType === "ASSET") await assertNameIsFree(tx, inserted);
			return {
				account: mapLedgerAccountRow(inserted),
				idempotentReplay: false,
			};
		}

		// Re-read existing row safely in the still-healthy transaction
		const [existing] = await tx
			.select()
			.from(ledgerAccounts)
			.where(
				and(
					eq(ledgerAccounts.userId, userId),
					eq(ledgerAccounts.code, storedCode),
				),
			)
			.limit(1);

		if (!existing) {
			throw new LedgerError(
				"LEDGER_INVALID_ENTRY",
				`Failed to resolve product ledger account "${storedCode}"`,
			);
		}

		if (
			existing.name !== trimmedName ||
			existing.accountType !== accountType ||
			existing.currency !== user.currency ||
			existing.normalBalance !== normalBalance
		) {
			throw new LedgerError(
				"LEDGER_ACCOUNT_CODE_CONFLICT",
				`Account with code "${storedCode}" already exists with different definition`,
			);
		}

		if (existing.archivedAt !== null) {
			throw new LedgerError(
				"LEDGER_ACCOUNT_CODE_CONFLICT",
				`Product ledger account "${storedCode}" is archived`,
			);
		}

		return {
			account: mapLedgerAccountRow(existing),
			idempotentReplay: true,
		};
	});
}

/** Two equal names in a list of accounts send money to the wrong one. */
// shortcut: two requests at the same instant can both pass, add a unique index when more than one person writes.
async function assertNameIsFree(
	tx: DatabaseTransaction,
	account: { id: string; userId: string; name: string },
) {
	const key = (name: string) => name.toLocaleLowerCase("tr-TR");
	const others = await tx
		.select({ name: ledgerAccounts.name, code: ledgerAccounts.code })
		.from(ledgerAccounts)
		.where(
			and(
				eq(ledgerAccounts.userId, account.userId),
				eq(ledgerAccounts.accountType, "ASSET"),
				isNull(ledgerAccounts.archivedAt),
				ne(ledgerAccounts.id, account.id),
			),
		);
	if (
		others.some(
			(o) =>
				o.code.startsWith(PRODUCT_LEDGER_ACCOUNT_PREFIX) &&
				key(o.name) === key(account.name),
		)
	) {
		throw new LedgerError(
			"LEDGER_ACCOUNT_CODE_CONFLICT",
			"Another open account has this name",
		);
	}
}

interface MoneyAccountParams {
	db: Database;
	userId: string;
	accountId: string;
}

/** The owner's own bank or cash account, locked against postings. */
async function lockMoneyAccount(
	tx: DatabaseTransaction,
	{ userId, accountId }: MoneyAccountParams,
) {
	const [account] = await tx
		.select()
		.from(ledgerAccounts)
		.where(
			and(
				eq(ledgerAccounts.id, accountId),
				eq(ledgerAccounts.userId, userId),
				eq(ledgerAccounts.accountType, "ASSET"),
			),
		)
		.for("update");
	if (!account?.code.startsWith(PRODUCT_LEDGER_ACCOUNT_PREFIX)) {
		throw new LedgerError("LEDGER_ACCOUNT_NOT_FOUND", "No such money account");
	}
	return account;
}

export async function renameMoneyAccount(
	params: MoneyAccountParams & { name: string },
): Promise<LedgerAccountRecord> {
	const name = params.name.trim();
	if (!name || name.length > 100) {
		throw new LedgerError(
			"LEDGER_INVALID_ENTRY",
			"Account name must be between 1 and 100 characters",
		);
	}
	return params.db.transaction(async (tx) => {
		const account = await lockMoneyAccount(tx, params);
		if (account.archivedAt) {
			throw new LedgerError("LEDGER_ACCOUNT_ARCHIVED", "Account is archived");
		}
		await assertNameIsFree(tx, { ...account, name });
		await tx
			.update(ledgerAccounts)
			.set({ name })
			.where(eq(ledgerAccounts.id, account.id));
		return mapLedgerAccountRow({ ...account, name });
	});
}

/** An archived account leaves every total, so it must hold no money. */
export async function archiveMoneyAccount(
	params: MoneyAccountParams,
): Promise<LedgerAccountRecord> {
	const { userId, accountId } = params;
	return params.db.transaction(async (tx) => {
		const account = await lockMoneyAccount(tx, params);
		if (!account.archivedAt) {
			const { balance } = await getLedgerAccountBalanceInTransaction({
				tx,
				userId,
				accountId,
			});
			if (parseMoneyString(balance).cents !== 0n) {
				throw new LedgerError(
					"LEDGER_ACCOUNT_HAS_BALANCE",
					"Account still holds money",
				);
			}
		}
		return archiveLedgerAccountInTransaction({ tx, userId, accountId });
	});
}
