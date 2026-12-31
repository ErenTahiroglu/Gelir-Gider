/**
 * Writes family money (DEC-3P). Money that passes through an account of the
 * owner stays a debt to the family until it is handed over: an asset and a
 * liability grow together, so it is never income and never free money.
 */
import { and, asc, eq, isNull } from "drizzle-orm";
import { formatIstanbulPurchaseDate } from "../credit-cards/calendar";
import { getServerNow } from "../credit-cards/clock";
import type { Database, DatabaseTransaction } from "../db/client";
import {
	familyFundedConsumptionRevisions,
	familyMoneyRevisions as revisions,
} from "../db/schema/family-consumption";
import { ledgerAccounts } from "../db/schema/ledger";
import { ensureDeterministicLedgerAccountInTransaction } from "../ledger/accounts";
import { parsePositiveMoneyString } from "../ledger/money";
import { PRODUCT_LEDGER_ACCOUNT_PREFIX } from "../ledger/product-accounts";
import { currentRevisions } from "../lib/current-revisions";
import {
	createCanonicalTransactionWithLedgerInTransaction,
	voidCanonicalTransactionWithLedgerInTransaction,
} from "../transactions/ledger-lifecycle";
import {
	PRODUCT_HTTP_SOURCE_TYPE,
	USER_VOID_REASON_CODE,
} from "../transactions/product-read-v2";
import {
	type FamilyMoneyRow,
	familyMoneyOf,
	heldOf,
	repaidOf,
	toFamilyMoney,
} from "./family-money-read";
import {
	FamilyConsumptionError,
	type FamilyConsumptionErrorCode,
	hash,
	locked,
} from "./service";

const HELD_ACCOUNT = "FAMILY_MONEY_HELD";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const invalid = () =>
	new FamilyConsumptionError("FAMILY_MONEY_INVALID_INPUT", 400);
const conflict = (code: FamilyConsumptionErrorCode) =>
	new FamilyConsumptionError(code, 409);
const notFound = () =>
	new FamilyConsumptionError("FAMILY_MONEY_NOT_FOUND", 404);

export interface FamilyMoneyInput {
	kind: unknown;
	consumptionId?: unknown;
	route?: unknown;
	occurredOn: unknown;
	amount: unknown;
	assetAccountId?: unknown;
	note?: unknown;
	idempotencyKey: string;
}

function uuid(value: unknown): string {
	if (typeof value !== "string" || !UUID.test(value)) throw invalid();
	return value.toLowerCase();
}

function normalize(input: FamilyMoneyInput, today: string) {
	const { occurredOn, note } = input;
	if (
		typeof occurredOn !== "string" ||
		!/^\d{4}-\d{2}-\d{2}$/.test(occurredOn) ||
		new Date(`${occurredOn}T00:00:00Z`).toJSON()?.slice(0, 10) !== occurredOn ||
		occurredOn > today
	) {
		throw invalid();
	}
	if (
		note !== undefined &&
		note !== null &&
		(typeof note !== "string" || note.trim().length > 500)
	) {
		throw invalid();
	}
	let amount: string;
	try {
		amount = parsePositiveMoneyString(input.amount).normalized;
	} catch {
		throw invalid();
	}
	const common = { occurredOn, amount, note: note?.trim() || null };
	const none = (value: unknown) => value === undefined || value === null;
	if (input.kind === "HANDOVER") {
		if (!none(input.consumptionId) || !none(input.route)) throw invalid();
		return {
			...common,
			kind: "HANDOVER" as const,
			consumptionId: null,
			route: null,
			assetAccountId: uuid(input.assetAccountId),
		};
	}
	if (input.kind !== "REPAYMENT") throw invalid();
	const consumptionId = uuid(input.consumptionId);
	const kind = "REPAYMENT" as const;
	if (input.route === "VIA_OWNER") {
		const assetAccountId = uuid(input.assetAccountId);
		return {
			...common,
			kind,
			consumptionId,
			route: "VIA_OWNER" as const,
			assetAccountId,
		};
	}
	if (input.route !== "DIRECT_TO_FAMILY" || !none(input.assetAccountId)) {
		throw invalid();
	}
	return {
		...common,
		kind,
		consumptionId,
		route: "DIRECT_TO_FAMILY" as const,
		assetAccountId: null,
	};
}

type Fields = ReturnType<typeof normalize>;

async function replayOf(
	tx: DatabaseTransaction,
	userId: string,
	idempotencyKey: string,
	fingerprint: string,
) {
	const [row] = await tx
		.select()
		.from(revisions)
		.where(
			and(
				eq(revisions.userId, userId),
				eq(revisions.idempotencyKey, idempotencyKey),
			),
		);
	if (!row) return null;
	if (row.revisionFingerprint !== fingerprint) {
		throw conflict("FAMILY_MONEY_IDEMPOTENCY_CONFLICT");
	}
	return { ...toFamilyMoney(row), idempotentReplay: true };
}

/** What is still open of a purchase the family made for another person. */
async function openAmount(
	tx: DatabaseTransaction,
	userId: string,
	consumptionId: string,
	money: FamilyMoneyRow[],
) {
	const [purchase] = currentRevisions(
		await tx
			.select()
			.from(familyFundedConsumptionRevisions)
			.where(
				and(
					eq(familyFundedConsumptionRevisions.userId, userId),
					eq(familyFundedConsumptionRevisions.consumptionId, consumptionId),
				),
			),
		(row) => row.consumptionId,
	);
	if (purchase?.beneficiary !== "OTHER") throw notFound();
	return (
		parsePositiveMoneyString(purchase.amount).cents -
		repaidOf(money, consumptionId)
	);
}

/** Moves the money on the owner's account against the debt to the family. */
async function post(
	tx: DatabaseTransaction,
	userId: string,
	fields: Fields & { assetAccountId: string },
	entryId: string,
	today: string,
) {
	const [account] = await tx
		.select({ type: ledgerAccounts.accountType, code: ledgerAccounts.code })
		.from(ledgerAccounts)
		.where(
			and(
				eq(ledgerAccounts.id, fields.assetAccountId),
				eq(ledgerAccounts.userId, userId),
				isNull(ledgerAccounts.archivedAt),
			),
		);
	if (
		account?.type !== "ASSET" ||
		!account.code.startsWith(PRODUCT_LEDGER_ACCOUNT_PREFIX)
	) {
		throw invalid();
	}
	const held = await ensureDeterministicLedgerAccountInTransaction({
		tx,
		userId,
		code: HELD_ACCOUNT,
		name: "Family money held",
		accountType: "LIABILITY",
	});
	const received = fields.kind === "REPAYMENT";
	const memo = received ? "Family money received" : "Family money handed over";
	const { transactionId } =
		await createCanonicalTransactionWithLedgerInTransaction({
			tx,
			userId,
			kind: received ? "FAMILY_MONEY_RECEIVED" : "FAMILY_MONEY_HANDED_OVER",
			idempotencyKey: `family-money:${entryId}`,
			occurredAt:
				fields.occurredOn === today
					? getServerNow()
					: new Date(`${fields.occurredOn}T12:00:00+03:00`),
			payload: {
				entryId,
				amount: fields.amount,
				assetAccountId: fields.assetAccountId,
			},
			source: {
				type: PRODUCT_HTTP_SOURCE_TYPE,
				ref: `family-money:${entryId}`,
			},
			ledger: {
				memo,
				lines: [
					{
						accountId: fields.assetAccountId,
						side: received ? "DEBIT" : "CREDIT",
						amount: fields.amount,
						memo,
					},
					{
						accountId: held.id,
						side: received ? "CREDIT" : "DEBIT",
						amount: fields.amount,
						memo,
					},
				],
			},
		});
	return transactionId;
}

function assertKey(key: string) {
	if (!key.trim() || key.length > 128) throw invalid();
}

export async function recordFamilyMoney(
	db: Database,
	userId: string,
	input: FamilyMoneyInput,
) {
	assertKey(input.idempotencyKey);
	const today = formatIstanbulPurchaseDate(getServerNow());
	const fields = normalize(input, today);
	const revisionFingerprint = await hash(["FAMILY_MONEY", fields]);
	return locked(db, userId, async (tx) => {
		const replay = await replayOf(
			tx,
			userId,
			input.idempotencyKey,
			revisionFingerprint,
		);
		if (replay) return replay;
		const money = await familyMoneyOf(tx, userId);
		const amount = parsePositiveMoneyString(fields.amount).cents;
		if (fields.kind === "REPAYMENT") {
			const open = await openAmount(tx, userId, fields.consumptionId, money);
			if (amount > open) throw conflict("FAMILY_MONEY_EXCEEDS_PURCHASE");
		} else if (amount > heldOf(money)) {
			throw conflict("FAMILY_MONEY_NOT_HELD");
		}
		const entryId = crypto.randomUUID();
		const { assetAccountId } = fields;
		const transactionId = assetAccountId
			? await post(tx, userId, { ...fields, assetAccountId }, entryId, today)
			: null;
		const [row] = await tx
			.insert(revisions)
			.values({
				...fields,
				entryId,
				userId,
				revisionNo: 1,
				operation: "CREATE",
				transactionId,
				idempotencyKey: input.idempotencyKey,
				revisionFingerprint,
			})
			.returning();
		if (!row) throw new Error("family money insert returned no row");
		return { ...toFamilyMoney(row), idempotentReplay: false };
	});
}

export async function voidFamilyMoney(
	db: Database,
	userId: string,
	entryId: string,
	input: { expectedRevisionNo: number; idempotencyKey: string },
) {
	assertKey(input.idempotencyKey);
	if (!UUID.test(entryId) || !Number.isInteger(input.expectedRevisionNo)) {
		throw invalid();
	}
	const revisionFingerprint = await hash([
		"FAMILY_MONEY_VOID",
		entryId.toLowerCase(),
		input.expectedRevisionNo,
	]);
	return locked(db, userId, async (tx) => {
		const replay = await replayOf(
			tx,
			userId,
			input.idempotencyKey,
			revisionFingerprint,
		);
		if (replay) return replay;
		const chain = await tx
			.select()
			.from(revisions)
			.where(and(eq(revisions.userId, userId), eq(revisions.entryId, entryId)))
			.orderBy(asc(revisions.revisionNo));
		const row = chain.at(-1);
		if (!row) throw notFound();
		if (row.operation === "VOID") throw conflict("FAMILY_MONEY_ALREADY_VOID");
		if (row.revisionNo !== input.expectedRevisionNo) {
			throw conflict("FAMILY_MONEY_REVISION_CONFLICT");
		}
		const rest = (await familyMoneyOf(tx, userId)).filter(
			(other) => other.entryId !== row.entryId,
		);
		// It was passed on: that entry must be withdrawn first.
		if (heldOf(rest) < 0n) throw conflict("FAMILY_MONEY_NOT_HELD");
		if (row.transactionId) {
			await voidCanonicalTransactionWithLedgerInTransaction({
				tx,
				userId,
				transactionId: row.transactionId,
				expectedRevisionNo: 1,
				idempotencyKey: `family-money-void:${row.entryId}`,
				reasonCode: USER_VOID_REASON_CODE,
				reasonNote: null,
				source: {
					type: PRODUCT_HTTP_SOURCE_TYPE,
					ref: `family-money-void:${row.entryId}`,
				},
			});
		}
		const { id: _id, createdAt: _createdAt, ...copied } = row;
		const [written] = await tx
			.insert(revisions)
			.values({
				...copied,
				revisionNo: row.revisionNo + 1,
				operation: "VOID",
				idempotencyKey: input.idempotencyKey,
				revisionFingerprint,
			})
			.returning();
		if (!written) throw new Error("family money insert returned no row");
		return { ...toFamilyMoney(written), idempotentReplay: false };
	});
}
