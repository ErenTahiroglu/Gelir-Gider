/**
 * How much the main reads cost as the history grows: round trips to the
 * database, wall time and processor time of this process. Local numbers show
 * growth and compare versions; they are not the latency of a deployed Worker.
 *
 * NON-PRODUCTION. Needs a local PostgreSQL in DATABASE_URL; synthetic data.
 * Run:  node --import tsx scripts/capacity-profile.ts --real
 */
import pgDriver from "pg";
import { getCashFlow } from "../src/cash-flow/service.ts";
import { formatIstanbulPurchaseDate } from "../src/credit-cards/calendar.ts";
import { recordCreditCardPurchase } from "../src/credit-cards/purchases.ts";
import { createCreditCardPurchaseSplit } from "../src/credit-cards/splits.ts";
import { createCreditCard } from "../src/credit-cards/service.ts";
import { listFamilyConsumption } from "../src/family-consumption/service.ts";
import { listContextFacts } from "../src/financial-context/service.ts";
import { createIncomeReceipt } from "../src/income/receipts.ts";
import { createIncomeSource } from "../src/income/sources.ts";
import { createProductLedgerAccount } from "../src/ledger/product-accounts.ts";
import { createManualExpense } from "../src/manual-expenses/service.ts";
import { createMidasAccount } from "../src/midas/service.ts";
import {
	closeMonth,
	getMonthClose,
	listMonthCloses,
} from "../src/month-close-v3/service.ts";
import { getMonthPlan, saveMonthPlan } from "../src/month-plan/service.ts";
import { listMonthReports } from "../src/month-report/service.ts";
import { recordOwnMoney } from "../src/own-money/service.ts";
import { createPerson } from "../src/people/people.ts";
import { listRecommendations } from "../src/recommendations/service.ts";
import { openVerifyDatabase, USER } from "./helpers/verify-db.ts";

const PURCHASES_A_MONTH = 60;
const STEPS = [6, 24];

let queries = 0;
const client = pgDriver.Client.prototype as unknown as {
	query: (...args: unknown[]) => unknown;
};
const send = client.query;
client.query = function count(...args: unknown[]) {
	queries++;
	return send.apply(this, args);
};

const { pg, db, close } = await openVerifyDatabase("capacity");
const key = () => crypto.randomUUID();
const months: string[] = [];
let day = `${formatIstanbulPurchaseDate(new Date()).slice(0, 7)}-01`;
const thisMonth = day.slice(0, 7);
while (months.length < Math.max(...STEPS)) {
	day = new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000)
		.toISOString()
		.slice(0, 10);
	months.push(day.slice(0, 7));
	day = `${day.slice(0, 7)}-01`;
}
months.reverse();
const at = (month: string, d: number) =>
	new Date(`${month}-${String(d).padStart(2, "0")}T12:00:00+03:00`);
const first = months[0] as string;

const account = async (code: string, accountType: "ASSET" | "INCOME") =>
	(
		await createProductLedgerAccount({
			db,
			userId: USER,
			code,
			name: code,
			accountType,
		})
	).account.id;
const bank = await account("BANK", "ASSET");
const income = await account("INC", "INCOME");
await recordOwnMoney(db, USER, {
	kind: "OPENING",
	accountId: bank,
	occurredOn: `${first}-01`,
	amount: "500000.00",
	idempotencyKey: key(),
});
await createMidasAccount({ db, userId: USER, ledgerAccountId: bank });
const categories = (
	await pg.query<{ id: string }>(
		"insert into spending_categories (user_id, name, default_budget_category) values ($1,'A','MANDATORY_EXPENSE'),($1,'B','DISCRETIONARY_SPEND') returning id",
		[USER],
	)
).rows.map((row) => row.id);
const source = await createIncomeSource({
	db,
	userId: USER,
	code: "PAY",
	name: "PAY",
	nature: "REGULAR",
	referenceMethod: "FIXED_MONTHLY",
	expectedMonthlyAmount: "20000.00",
	incomeLedgerAccountId: income,
	activeFrom: `${first}-01`,
} as never);
const { cardId } = await createCreditCard({
	db,
	userId: USER,
	code: "CARD_A",
	displayName: "A",
	issuer: "Bank",
	statementDay: 1,
	dueDay: 15,
	creditLimit: "9000000.00",
	occurredAt: at(first, 1),
	idempotencyKey: key(),
});

const { person: friend } = await createPerson({
	db,
	userId: USER,
	displayName: "Friend",
	relationship: "FRIEND",
	occurredAt: at(first, 1),
	idempotencyKey: key(),
} as never);

async function addMonth(month: string) {
	await createIncomeReceipt({
		db,
		userId: USER,
		sourceId: source.id,
		idempotencyKey: key(),
		receivedAt: at(month, 2),
		amount: "20000.00",
		destinationAccountId: bank,
		provenance: { type: "VERIFY", ref: key() },
	});
	for (let i = 0; i < PURCHASES_A_MONTH; i++) {
		const own = {
			occurredAt: at(month, 3 + (i % 24)),
			idempotencyKey: key(),
		};
		if (i % 3 === 0) {
			await createManualExpense(db, USER, {
				...own,
				amount: "40.00",
				sourceAssetAccountId: bank,
				spendingCategoryId: categories[i % 2],
				budgetCategory: i % 2 ? "DISCRETIONARY_SPEND" : "MANDATORY_EXPENSE",
			} as never);
		} else {
			const { eventId } = await recordCreditCardPurchase({
				...own,
				db,
				userId: USER,
				cardId,
				amount: "55.00",
				purchaseCategory: i % 2 ? "DISCRETIONARY_SPEND" : "MANDATORY_EXPENSE",
				spendingCategoryId: categories[i % 2],
			} as never);
			if (i % 6 === 1) {
				await createCreditCardPurchaseSplit({
					...own,
					idempotencyKey: key(),
					db,
					userId: USER,
					purchaseEventId: eventId,
					method: "EQUAL",
					participants: [{ personId: friend.personId }],
				});
			}
		}
	}
	await closeMonth(db, USER, {
		month,
		expectedRevisionNo: 0,
		recordsConfirmed: true,
		familyRecordsConfirmed: true,
		idempotencyKey: key(),
	});
}

const last = months.at(-1) as string;
const reads: [string, () => Promise<unknown>][] = [
	["cash flow", () => getCashFlow(db, USER, {} as never)],
	["month plan", () => getMonthPlan(db, USER, thisMonth)],
	["month close", () => getMonthClose(db, USER, last)],
	["closed months", () => listMonthCloses(db, USER)],
	["reports", () => listMonthReports(db, USER)],
	["recommendations", () => listRecommendations(db, USER)],
	["family spending", () => listFamilyConsumption(db, USER)],
	["context", () => listContextFacts(db, USER)],
];
async function measure() {
	const out: Record<string, object> = {};
	for (const [name, read] of reads) {
		await read();
		const runs = 7;
		const wall: number[] = [];
		queries = 0;
		const cpu = process.cpuUsage();
		let bytes = 0;
		for (let i = 0; i < runs; i++) {
			const from = performance.now();
			bytes = JSON.stringify(await read()).length;
			wall.push(performance.now() - from);
		}
		const { user, system } = process.cpuUsage(cpu);
		wall.sort((a, b) => a - b);
		out[name] = {
			queries: queries / runs,
			"median ms": Math.round(wall[3] as number),
			"cpu ms": Math.round((user + system) / runs / 100) / 10,
			"answer kB": Math.round(bytes / 102.4) / 10,
		};
	}
	console.table(out);
}

let done = 0;
for (const step of STEPS) {
	for (const month of months.slice(months.length - step, months.length - done))
		await addMonth(month);
	done = step;
	console.log(`\n${step} months, ${step * PURCHASES_A_MONTH} purchases`);
	await measure();
}
await close();
