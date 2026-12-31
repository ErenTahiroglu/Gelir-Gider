/**
 * What the owner could really set aside today: the counted money less every
 * claim on it, once, and less living costs up to the next income that has a
 * date. No fixed number of days (DEC-RES). It is a measurement, not a figure of
 * a month, and never says which part the owner earned: the ledger does not
 * record it.
 */
import { and, eq, like } from "drizzle-orm";
import { getEffectiveBasicLivingTarget } from "../budget/basic-living-config-v2";
import type { Database, DatabaseTransaction } from "../db/client";
import { ledgerAccounts, midasAccounts } from "../db/schema";
import { familyMoneyIn } from "../family-consumption/family-money-read";
import { contextInForce, reservesUntil } from "../financial-context/service";
import { formatSignedCentsToMoney } from "../ledger/money";
import { PRODUCT_LEDGER_ACCOUNT_PREFIX } from "../ledger/product-accounts";
import { getMidasLiquidityStateInTransaction } from "../midas/service";
import { alertSettingsOf } from "../notifications/settings";
import { openingDoubts } from "../own-money/service";
import {
	addDays,
	assetBalance,
	cardClaimsOf,
	cents,
	confirmedIncomeEnds,
	earmarksOf,
	max,
	openEntitlementsOf,
	payablesOf,
	projectShortWindow,
	sum,
} from "./service";

const money = formatSignedCentsToMoney;
const DAY_MS = 86_400_000;
const PROJECTION_DAYS = [30, 90];

/**
 * The next open income with a date, from a source that has not ended by then.
 * Only regular sources have expected income, so support never counts here.
 */
async function nextReliableIncome(
	tx: DatabaseTransaction,
	userId: string,
	today: string,
) {
	const ends = new Map(
		(await confirmedIncomeEnds(tx, userId)).map((e) => [e.sourceId, e.date]),
	);
	return (await openEntitlementsOf(tx, userId))
		.flatMap((e) =>
			e.expectedReceiptOn !== null &&
			e.expectedReceiptOn > today &&
			cents(e.outstandingAmount) > 0n &&
			e.expectedReceiptOn <= (ends.get(e.sourceId) ?? "9999-12-31")
				? [{ id: e.entitlementId, on: e.expectedReceiptOn }]
				: [],
		)
		.sort((a, b) => a.on.localeCompare(b.on))[0];
}

export async function surplusNow(
	tx: DatabaseTransaction,
	userId: string,
	today: string,
) {
	const unknown = (reasons: string[]) => ({
		state: "UNAVAILABLE" as const,
		value: null,
		reasons: reasons.sort(),
		parts: null,
		measuredOn: today,
		nextIncomeOn: null,
		independentPart: null,
		projections: [],
		inputs: null,
	});
	const [midas] = await tx
		.select({
			id: midasAccounts.id,
			ledgerAccountId: midasAccounts.ledgerAccountId,
		})
		.from(midasAccounts)
		.where(eq(midasAccounts.userId, userId))
		.limit(1);
	if (!midas) return unknown(["NO_LIQUIDITY_ACCOUNT"]);
	const living = await getEffectiveBasicLivingTarget({
		db: tx as unknown as Database,
		userId,
		periodMonth: today.slice(0, 7),
	});
	const income = await nextReliableIncome(tx, userId, today);
	if (!living || !income) {
		return unknown([
			...(living ? [] : ["NO_LIVING_TARGET"]),
			...(income ? [] : ["NO_RELIABLE_INCOME_DATE"]),
		]);
	}

	const reasons = new Set(["FORECAST"]);
	const settings = await alertSettingsOf(tx, userId);
	const marked = new Set(settings.liquidAccountIds);
	const state = await getMidasLiquidityStateInTransaction({
		tx,
		userId,
		midasAccountId: midas.id,
	});
	let liquidity = cents(state.physicalBalance);
	const counted = new Set([midas.ledgerAccountId]);
	for (const account of await tx
		.select({ id: ledgerAccounts.id })
		.from(ledgerAccounts)
		.where(
			and(
				eq(ledgerAccounts.userId, userId),
				eq(ledgerAccounts.accountType, "ASSET"),
				like(
					ledgerAccounts.code,
					`${PRODUCT_LEDGER_ACCOUNT_PREFIX.replace("_", "\\_")}%`,
				),
			),
		)) {
		if (account.id === midas.ledgerAccountId) continue;
		const balance = await assetBalance(tx, account.id);
		if (marked.has(account.id)) {
			liquidity += balance;
			counted.add(account.id);
		} else if (balance > 0n) reasons.add("UNMARKED_ACCOUNTS_HAVE_MONEY");
		else if (balance < 0n) reasons.add("UNMARKED_ACCOUNT_BELOW_ZERO");
	}

	for (const doubt of await openingDoubts(tx, userId, counted)) {
		reasons.add(doubt);
	}

	const { bucketBalance, emergency, otherEarmarks } = earmarksOf(state.buckets);
	const card = await cardClaimsOf(tx, userId, state.buckets);
	for (const reason of card.reasons) reasons.add(reason);
	const payables = (await payablesOf(tx, userId)).filter(
		(p) => p.remaining > 0n,
	);
	const days = BigInt((Date.parse(income.on) - Date.parse(today)) / DAY_MS);
	// Rounded up: a cent too much is safer than a cent too little.
	const livingCosts = (cents(living.monthlyTargetAmount) * days + 29n) / 30n;

	const facts = await reservesUntil(tx, userId, today, addDays(income.on, -1));
	const asked = new Map<string | null, bigint>();
	for (const fact of facts) {
		asked.set(
			fact.midasBucketId,
			(asked.get(fact.midasBucketId) ?? 0n) + cents(fact.amount),
		);
	}
	// A pool is already out of the money: only what it does not cover counts.
	const reserves = sum(
		[...asked].map(([id, amount]) =>
			id ? max(0n, amount - (bucketBalance.get(id) ?? 0n)) : amount,
		),
	);
	if (
		asked.has(null) &&
		state.buckets.some(
			(b) => b.bucketType !== "CREDIT_CARD_RESERVE" && cents(b.balance) > 0n,
		)
	) {
		reasons.add("RESERVE_MAY_BE_COUNTED_TWICE");
	}
	const context = await contextInForce(tx, userId, today);
	if (
		facts.length === 0 &&
		context.some((fact) => fact.dimension === "TRANSITION")
	) {
		reasons.add("TRANSITION_WITHOUT_RESERVE");
	}
	if (context.some((f) => f.currencyCode && f.currencyCode !== "TRY")) {
		reasons.add("CONTEXT_CURRENCY_NOT_TRY");
	}
	const soon = addDays(today, settings.incomeEndingDays);
	if (
		(await confirmedIncomeEnds(tx, userId)).some(
			(e) => e.date >= today && e.date <= soon,
		)
	) {
		reasons.add("INCOME_ENDS_SOON");
	}
	const familyMoneyHeld = await familyMoneyIn(tx, userId, counted);

	const owed = sum(payables.map((p) => p.remaining));
	const balance =
		liquidity -
		emergency -
		otherEarmarks -
		card.total -
		owed -
		livingCosts -
		reserves -
		familyMoneyHeld;
	const projections = [];
	for (const length of PROJECTION_DAYS) {
		const window = await projectShortWindow(tx, userId, today, length);
		if (window) {
			projections.push({
				days: length,
				minimum: money(window.minimum),
				reasons: window.reasons,
			});
		}
	}
	return {
		state: "QUALIFIED" as const,
		value: money(max(0n, balance)),
		reasons: [...reasons].sort(),
		parts: {
			liquidity: money(liquidity),
			emergency: money(emergency),
			otherEarmarks: money(otherEarmarks),
			cardDebt: money(card.total),
			payables: money(owed),
			livingCosts: money(livingCosts),
			reserves: money(reserves),
			familyMoneyHeld: money(familyMoneyHeld),
			/** Below zero, this much is missing. */
			balance: money(balance),
		},
		measuredOn: today,
		nextIncomeOn: income.on,
		independentPart: {
			state: "UNAVAILABLE" as const,
			value: null,
			reasons: ["PROVENANCE_UNKNOWN"],
		},
		projections,
		inputs: {
			entitlementId: income.id,
			reserveRevisionIds: facts.map((f) => f.id).sort(),
			statementIds: card.statementIds,
			obligationIds: payables.map((p) => p.id).sort(),
			countedAccountIds: [...counted].sort(),
		},
	};
}
