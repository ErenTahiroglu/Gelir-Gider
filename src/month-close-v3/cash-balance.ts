/**
 * What really came to and left the owner's money accounts between two
 * instants, from the posted journals. An opening balance was already there,
 * a move between own accounts is zero, and a record that was cancelled never
 * happened. Money of the family is in the sum and shown apart.
 */
import { and, eq, gte, inArray, isNotNull, like, lt } from "drizzle-orm";
import type { DatabaseTransaction } from "../db/client";
import { creditCardSystemAccounts } from "../db/schema/credit-card-ledger";
import {
	journalEntries,
	journalLines,
	ledgerAccounts,
} from "../db/schema/ledger";
import { midasAccounts } from "../db/schema/midas";
import { FAMILY_MONEY_ACCOUNT } from "../family-consumption/family-money-read";
import { parseAggregateMoneyString } from "../ledger/money";
import { PRODUCT_LEDGER_ACCOUNT_PREFIX } from "../ledger/product-accounts";
import { openingsOf } from "../own-money/service";

const cents = (value: string) => parseAggregateMoneyString(value).cents;

async function accountsOf(tx: DatabaseTransaction, userId: string) {
	const own = await tx
		.select({ id: ledgerAccounts.id })
		.from(ledgerAccounts)
		.where(
			and(
				eq(ledgerAccounts.userId, userId),
				eq(ledgerAccounts.accountType, "ASSET"),
				// "_" is a wildcard in LIKE.
				like(
					ledgerAccounts.code,
					`${PRODUCT_LEDGER_ACCOUNT_PREFIX.replace("_", "\\_")}%`,
				),
			),
		);
	const midas = await tx
		.select({ id: midasAccounts.ledgerAccountId })
		.from(midasAccounts)
		.where(eq(midasAccounts.userId, userId));
	const [equity] = await tx
		.select({ id: creditCardSystemAccounts.ledgerAccountId })
		.from(creditCardSystemAccounts)
		.where(
			and(
				eq(creditCardSystemAccounts.userId, userId),
				eq(creditCardSystemAccounts.role, "OPENING_EQUITY"),
			),
		);
	const [family] = await tx
		.select({ id: ledgerAccounts.id })
		.from(ledgerAccounts)
		.where(
			and(
				eq(ledgerAccounts.userId, userId),
				eq(ledgerAccounts.code, FAMILY_MONEY_ACCOUNT),
			),
		);
	return {
		money: new Set([...own, ...midas].map((row) => row.id)),
		equity: equity?.id,
		family: family?.id,
	};
}

/**
 * Whether the accounts were known for the whole time: money that an opening
 * balance found on a later day came before it, and nobody recorded how.
 */
async function startOfRecords(
	tx: DatabaseTransaction,
	userId: string,
	money: Set<string>,
	from: Date,
	until: Date,
) {
	const [first] = await tx
		.select({ id: journalEntries.id })
		.from(journalLines)
		.innerJoin(
			journalEntries,
			eq(journalEntries.id, journalLines.journalEntryId),
		)
		.where(
			and(
				inArray(journalLines.accountId, [...money]),
				eq(journalEntries.status, "POSTED"),
				lt(journalEntries.occurredAt, until),
			),
		)
		.limit(1);
	if (!first) return "AFTER" as const;
	for (const [accountId, opening] of await openingsOf(tx, userId)) {
		if (money.has(accountId) && opening.at > from && opening.hadMoney) {
			return "WITHIN" as const;
		}
	}
	return "BEFORE" as const;
}

/** Null when the owner has no money account. */
export async function cashBalance(
	tx: DatabaseTransaction,
	userId: string,
	from: Date,
	until: Date,
	knownUntil: Date,
) {
	const { money, equity, family } = await accountsOf(tx, userId);
	if (money.size === 0) return null;
	const cancelled = new Set(
		(
			await tx
				.select({ id: journalEntries.reversalOfEntryId })
				.from(journalEntries)
				.where(
					and(
						eq(journalEntries.userId, userId),
						isNotNull(journalEntries.reversalOfEntryId),
						lt(journalEntries.createdAt, knownUntil),
					),
				)
		).map((row) => row.id),
	);
	const rows = await tx
		.select({
			entryId: journalEntries.id,
			reversalOf: journalEntries.reversalOfEntryId,
			accountId: journalLines.accountId,
			debit: journalLines.debit,
			credit: journalLines.credit,
		})
		.from(journalLines)
		.innerJoin(
			journalEntries,
			eq(journalEntries.id, journalLines.journalEntryId),
		)
		.where(
			and(
				eq(journalEntries.userId, userId),
				eq(journalEntries.status, "POSTED"),
				gte(journalEntries.occurredAt, from),
				lt(journalEntries.occurredAt, until),
				lt(journalEntries.createdAt, knownUntil),
				inArray(
					journalLines.accountId,
					[...money, equity, family].filter((id) => id !== undefined),
				),
			),
		);
	const entries = new Map<
		string,
		{ net: bigint; opening: boolean; family: boolean }
	>();
	for (const row of rows) {
		if (row.reversalOf || cancelled.has(row.entryId)) continue;
		const entry = entries.get(row.entryId) ?? {
			net: 0n,
			opening: false,
			family: false,
		};
		if (money.has(row.accountId))
			entry.net += cents(row.debit) - cents(row.credit);
		if (row.accountId === equity) entry.opening = true;
		if (row.accountId === family) entry.family = true;
		entries.set(row.entryId, entry);
	}
	const recordsStart = await startOfRecords(tx, userId, money, from, until);
	const total = { recordsStart, in: 0n, out: 0n, familyIn: 0n, familyOut: 0n };
	for (const { net, opening, family: ofFamily } of entries.values()) {
		if (opening) continue;
		if (net > 0n) {
			total.in += net;
			if (ofFamily) total.familyIn += net;
		} else {
			total.out -= net;
			if (ofFamily) total.familyOut -= net;
		}
	}
	return total;
}
