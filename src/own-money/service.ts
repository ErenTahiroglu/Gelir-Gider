/**
 * The owner's own money (S10): what an account held at the start (against
 * opening equity) and moves between own accounts. Neither is income,
 * consumption or cash flow. The canonical transaction is the only record.
 */
import { and, eq, inArray, isNull, lt, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { formatIstanbulPurchaseDate } from "../credit-cards/calendar";
import { getServerNow } from "../credit-cards/clock";
import type { Database, DatabaseTransaction } from "../db/client";
import {
	journalEntries,
	journalLines,
	ledgerAccounts,
} from "../db/schema/ledger";
import {
	transactionRevisions as revisions,
	canonicalTransactions as transactions,
} from "../db/schema/transactions";
import { parseMoneyString, parsePositiveMoneyString } from "../ledger/money";
import { PRODUCT_LEDGER_ACCOUNT_PREFIX } from "../ledger/product-accounts";
import { ensureUserExpenseSystemAccountsInTransaction } from "../ledger/system-expense-accounts";
import { currentRevisions } from "../lib/current-revisions";
import { orMidasShort } from "../midas/short";
import {
	createCanonicalTransactionWithLedgerInTransaction,
	voidCanonicalTransactionWithLedgerInTransaction,
} from "../transactions/ledger-lifecycle";
import {
	PRODUCT_HTTP_SOURCE_TYPE,
	USER_VOID_REASON_CODE,
} from "../transactions/product-read-v2";
import {
	createCanonicalTransactionInTransaction,
	voidCanonicalTransactionInTransaction,
} from "../transactions/service";

export type OwnMoneyErrorCode =
	| "OWN_MONEY_INVALID_INPUT"
	| "OWN_MONEY_NOT_FOUND"
	| "OWN_MONEY_ALREADY_OPENED"
	| "OWN_MONEY_RECORDS_BEFORE_OPENING"
	| "OWN_MONEY_BEFORE_OPENING"
	| "OWN_MONEY_ACCOUNT_SHORT"
	| "OWN_MONEY_ALREADY_VOID"
	| "OWN_MONEY_REVISION_CONFLICT"
	| "OWN_MONEY_IDEMPOTENCY_CONFLICT";

export class OwnMoneyError extends Error {
	constructor(
		readonly code: OwnMoneyErrorCode,
		readonly status: 400 | 404 | 409,
	) {
		super(code);
		this.name = "OwnMoneyError";
	}
}

const invalid = () => new OwnMoneyError("OWN_MONEY_INVALID_INPUT", 400);
const conflict = (code: OwnMoneyErrorCode) => new OwnMoneyError(code, 409);
const short = () => conflict("OWN_MONEY_ACCOUNT_SHORT");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KINDS = {
	OPENING: "ACCOUNT_OPENING_BALANCE",
	TRANSFER: "OWN_ACCOUNT_TRANSFER",
} as const;
type Kind = keyof typeof KINDS;

export interface OwnMoneyInput {
	kind: unknown;
	accountId: unknown;
	toAccountId?: unknown;
	occurredOn: unknown;
	amount: unknown;
	note?: unknown;
	idempotencyKey: string;
}

/** What is stored, in this order; a replay must say the same. */
type Fields = {
	kind: Kind;
	accountId: string;
	toAccountId: string | null;
	occurredOn: string;
	amount: string;
	note: string | null;
};

const isNothing = (amount: string) => amount === "0.00";

const uuid = (value: unknown) => {
	if (typeof value !== "string" || !UUID.test(value)) throw invalid();
	return value.toLowerCase();
};

/** A real calendar day that is not in the future. */
export const isDayUpTo = (value: unknown, today: string): value is string =>
	typeof value === "string" &&
	/^\d{4}-\d{2}-\d{2}$/.test(value) &&
	new Date(`${value}T00:00:00Z`).toJSON()?.slice(0, 10) === value &&
	value <= today;

/** The instant of a record that has only a day: now for today, else noon. */
export const instantOfDay = (day: string, now: Date) =>
	day === formatIstanbulPurchaseDate(now)
		? now
		: new Date(`${day}T12:00:00+03:00`);

function normalize(input: OwnMoneyInput, today: string): Fields {
	const { kind, occurredOn, note } = input;
	if (kind !== "OPENING" && kind !== "TRANSFER") throw invalid();
	if (!isDayUpTo(occurredOn, today)) throw invalid();
	if (
		note !== undefined &&
		note !== null &&
		(typeof note !== "string" || note.trim().length > 500)
	) {
		throw invalid();
	}
	let amount: string;
	try {
		// An account can start with nothing; a move of nothing is no move.
		const parse =
			kind === "OPENING" ? parseMoneyString : parsePositiveMoneyString;
		amount = parse(input.amount).normalized;
	} catch {
		throw invalid();
	}
	const accountId = uuid(input.accountId);
	let toAccountId: string | null = null;
	if (kind === "TRANSFER") {
		toAccountId = uuid(input.toAccountId);
		if (toAccountId === accountId) throw invalid();
	} else if (input.toAccountId !== undefined && input.toAccountId !== null) {
		throw invalid();
	}
	return {
		kind,
		accountId,
		toAccountId,
		occurredOn,
		amount,
		note: note?.trim() || null,
	};
}

const fieldsOf = (payload: unknown): Fields => {
	const p = payload as Fields;
	return {
		kind: p.kind,
		accountId: p.accountId,
		toAccountId: p.toAccountId,
		occurredOn: p.occurredOn,
		amount: p.amount,
		note: p.note,
	};
};
const same = (a: Fields, b: Fields) => JSON.stringify(a) === JSON.stringify(b);

function assertKey(key: string) {
	if (!key.trim() || key.length > 128) throw invalid();
}

/** One writer per user, so replay and the one-opening rule cannot race. */
function locked<T>(
	db: Database,
	userId: string,
	work: (tx: DatabaseTransaction) => Promise<T>,
) {
	return db.transaction(async (tx) => {
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtextextended(${`own-money:${userId}`}, 0))`,
		);
		return work(tx);
	});
}

const chains = (tx: Database | DatabaseTransaction, userId: string) =>
	tx
		.select({
			id: transactions.id,
			kind: transactions.kind,
			revisionNo: revisions.revisionNo,
			operation: revisions.operation,
			idempotencyKey: revisions.idempotencyKey,
			payload: revisions.payload,
			createdAt: revisions.createdAt,
		})
		.from(revisions)
		.innerJoin(transactions, eq(transactions.id, revisions.transactionId))
		.where(
			and(
				eq(transactions.userId, userId),
				inArray(transactions.kind, Object.values(KINDS)),
			),
		);

/** The write an idempotency key was used for, in any part of the product. */
export async function usedKey(
	tx: DatabaseTransaction,
	userId: string,
	idempotencyKey: string,
) {
	const [row] = await tx
		.select({
			id: transactions.id,
			kind: transactions.kind,
			operation: revisions.operation,
			revisionNo: revisions.revisionNo,
			payload: revisions.payload,
		})
		.from(revisions)
		.innerJoin(transactions, eq(transactions.id, revisions.transactionId))
		.where(
			and(
				eq(revisions.userId, userId),
				eq(revisions.idempotencyKey, idempotencyKey.trim()),
			),
		);
	return row;
}

/** Whether these are open accounts of the user that hold money. */
export async function areMoneyAccounts(
	tx: DatabaseTransaction,
	userId: string,
	ids: string[],
) {
	const rows = await tx
		.select({ type: ledgerAccounts.accountType, code: ledgerAccounts.code })
		.from(ledgerAccounts)
		.where(
			and(
				inArray(ledgerAccounts.id, ids),
				eq(ledgerAccounts.userId, userId),
				isNull(ledgerAccounts.archivedAt),
			),
		);
	return (
		rows.length === ids.length &&
		rows.every(
			(row) =>
				row.type === "ASSET" &&
				row.code.startsWith(PRODUCT_LEDGER_ACCOUNT_PREFIX),
		)
	);
}

/** The opening balance is the first record of its account, and the only one. */
async function assertCanOpen(
	tx: DatabaseTransaction,
	userId: string,
	fields: Fields,
	at: Date,
) {
	if ((await openingsOf(tx, userId)).has(fields.accountId)) {
		throw conflict("OWN_MONEY_ALREADY_OPENED");
	}
	if (await hasRecordsBefore(tx, fields.accountId, at)) {
		throw conflict("OWN_MONEY_RECORDS_BEFORE_OPENING");
	}
}

/** The start of the day of each opening balance, by account. */
export async function openingsOf(tx: DatabaseTransaction, userId: string) {
	return new Map(
		currentRevisions(await chains(tx, userId), (row) => row.id)
			.filter((row) => row.kind === KINDS.OPENING)
			.map((row) => {
				const { accountId, occurredOn, amount } = fieldsOf(row.payload);
				return [
					accountId as string,
					{
						at: new Date(`${occurredOn}T00:00:00+03:00`),
						hadMoney: Number(amount) !== 0,
					},
				] as const;
			}),
	);
}

/**
 * Why the sum of these accounts may be wrong: an account without an opening
 * balance may have held money, and an opening balance may already contain a
 * record from before it.
 */
export async function openingDoubts(
	tx: DatabaseTransaction,
	userId: string,
	accountIds: Set<string>,
) {
	const openings = await openingsOf(tx, userId);
	const doubts = new Set<string>();
	for (const accountId of accountIds) {
		const at = openings.get(accountId)?.at;
		if (!at) doubts.add("OPENING_NOT_STATED");
		else if (await hasRecordsBefore(tx, accountId, at)) {
			doubts.add("RECORDS_BEFORE_OPENING");
		}
	}
	return doubts;
}

/** Whether an entry that still counts touched the account before this time. */
export async function hasRecordsBefore(
	tx: DatabaseTransaction,
	accountId: string,
	at: Date,
) {
	const reversal = alias(journalEntries, "reversal");
	const [earlier] = await tx
		.select({ id: journalEntries.id })
		.from(journalLines)
		.innerJoin(
			journalEntries,
			eq(journalEntries.id, journalLines.journalEntryId),
		)
		.where(
			and(
				eq(journalLines.accountId, accountId),
				lt(journalEntries.occurredAt, at),
				isNull(journalEntries.reversalOfEntryId),
				notExists(
					tx
						.select({ id: reversal.id })
						.from(reversal)
						.where(eq(reversal.reversalOfEntryId, journalEntries.id)),
				),
			),
		)
		.limit(1);
	return earlier !== undefined;
}

export async function recordOwnMoney(
	db: Database,
	userId: string,
	input: OwnMoneyInput,
) {
	assertKey(input.idempotencyKey);
	const now = getServerNow();
	const fields = normalize(input, formatIstanbulPurchaseDate(now));
	return locked(db, userId, async (tx) => {
		const used = await usedKey(tx, userId, input.idempotencyKey);
		if (used) {
			if (
				used.kind !== KINDS[fields.kind] ||
				used.operation !== "CREATE" ||
				!same(fieldsOf(used.payload), fields)
			) {
				throw conflict("OWN_MONEY_IDEMPOTENCY_CONFLICT");
			}
			return { id: used.id, revisionNo: 1, idempotentReplay: true };
		}
		const { kind, accountId, toAccountId, occurredOn, amount } = fields;
		const accounts = toAccountId ? [accountId, toAccountId] : [accountId];
		if (!(await areMoneyAccounts(tx, userId, accounts))) throw invalid();
		// An opening balance is there before the records of its day.
		const occurredAt =
			kind === "OPENING"
				? new Date(`${occurredOn}T00:00:00+03:00`)
				: instantOfDay(occurredOn, now);
		if (kind === "OPENING") {
			await assertCanOpen(tx, userId, fields, occurredAt);
		} else {
			const openings = await openingsOf(tx, userId);
			for (const id of [accountId, toAccountId ?? accountId]) {
				const opened = openings.get(id);
				if (opened && occurredAt < opened.at) {
					throw conflict("OWN_MONEY_BEFORE_OPENING");
				}
			}
		}
		const [debit, credit] = toAccountId
			? [toAccountId, accountId]
			: [
					accountId,
					(await ensureUserExpenseSystemAccountsInTransaction(tx, userId))
						.OPENING_EQUITY,
				];
		const memo = toAccountId ? "Own account transfer" : "Opening balance";
		const record = {
			tx,
			userId,
			kind: KINDS[kind],
			idempotencyKey: input.idempotencyKey,
			occurredAt,
			payload: fields,
			source: {
				type: PRODUCT_HTTP_SOURCE_TYPE,
				ref: `own-money:${input.idempotencyKey.trim()}`,
			},
		};
		if (isNothing(amount)) {
			// The ledger has no lines of zero; the statement itself is the record.
			const { transactionId } =
				await createCanonicalTransactionInTransaction(record);
			return { id: transactionId, revisionNo: 1, idempotentReplay: false };
		}
		const { transactionId } = await orMidasShort(
			() =>
				createCanonicalTransactionWithLedgerInTransaction({
					...record,
					ledger: {
						memo,
						lines: [
							{ accountId: debit, side: "DEBIT", amount, memo },
							{ accountId: credit, side: "CREDIT", amount, memo },
						],
					},
				}),
			short,
		);
		return { id: transactionId, revisionNo: 1, idempotentReplay: false };
	});
}

export async function voidOwnMoney(
	db: Database,
	userId: string,
	id: string,
	input: { expectedRevisionNo: number; idempotencyKey: string },
) {
	assertKey(input.idempotencyKey);
	if (!UUID.test(id) || !Number.isInteger(input.expectedRevisionNo)) {
		throw invalid();
	}
	const transactionId = id.toLowerCase();
	return locked(db, userId, async (tx) => {
		const used = await usedKey(tx, userId, input.idempotencyKey);
		if (used) {
			if (
				used.id !== transactionId ||
				used.operation !== "VOID" ||
				used.revisionNo !== input.expectedRevisionNo + 1
			) {
				throw conflict("OWN_MONEY_IDEMPOTENCY_CONFLICT");
			}
			return {
				id: transactionId,
				revisionNo: used.revisionNo,
				idempotentReplay: true,
			};
		}
		const row = (await chains(tx, userId))
			.filter((r) => r.id === transactionId)
			.sort((a, b) => a.revisionNo - b.revisionNo)
			.at(-1);
		if (!row) throw new OwnMoneyError("OWN_MONEY_NOT_FOUND", 404);
		if (row.operation === "VOID") throw conflict("OWN_MONEY_ALREADY_VOID");
		if (row.revisionNo !== input.expectedRevisionNo) {
			throw conflict("OWN_MONEY_REVISION_CONFLICT");
		}
		const cancel = {
			tx,
			userId,
			transactionId,
			expectedRevisionNo: row.revisionNo,
			idempotencyKey: input.idempotencyKey,
			reasonCode: USER_VOID_REASON_CODE,
			reasonNote: null,
			source: {
				type: PRODUCT_HTTP_SOURCE_TYPE,
				ref: `own-money-void:${input.idempotencyKey.trim()}`,
			},
		};
		if (isNothing(fieldsOf(row.payload).amount)) {
			await voidCanonicalTransactionInTransaction(cancel);
		} else {
			await orMidasShort(
				() => voidCanonicalTransactionWithLedgerInTransaction(cancel),
				short,
			);
		}
		return {
			id: transactionId,
			revisionNo: row.revisionNo + 1,
			idempotentReplay: false,
		};
	});
}

export async function listOwnMoney(db: Database, userId: string) {
	return {
		items: currentRevisions(await chains(db, userId), (row) => row.id)
			.sort(
				(a, b) =>
					fieldsOf(b.payload).occurredOn.localeCompare(
						fieldsOf(a.payload).occurredOn,
					) || b.createdAt.getTime() - a.createdAt.getTime(),
			)
			.map((row) => ({
				id: row.id,
				revisionNo: row.revisionNo,
				...fieldsOf(row.payload),
			})),
	};
}
