/** Words for the codes of the import, shared by its screens. */
import type { ImportRowDetail, ImportRowStatus } from "../../api/imports-types";
import { formatMoneyToTry } from "../../lib/money";
import { SPENDING_CLASS, type SpendingClass } from "../../lib/spending-class";

export const ROW_TYPE: Record<ImportRowDetail["recordType"], string> = {
	CREDIT_CARD_PURCHASE: "Kart harcaması",
	INCOME_RECEIPT: "Gelir",
	UNSUPPORTED: "Desteklenmeyen kayıt",
};

export const ROW_STATUS: Record<ImportRowStatus, string> = {
	READY: "Hazır",
	NEEDS_REVIEW: "İnceleme Gerekiyor",
	POSSIBLE_DUPLICATE: "Olası Tekrar",
	EXACT_DUPLICATE: "Aynı Kayıt",
	APPLIED: "Uygulandı",
	LINKED_EXISTING: "Mevcut Kayda Bağlandı",
	SKIPPED: "Atlandı",
	UNSUPPORTED: "Desteklenmiyor",
};

/** What the bank document reader gives as the name, with its version. */
const FROM_DOCUMENT = /^statement-table-\d+\.csv$/;
export const sourceName = (batch: { sourceFileName: string | null }) =>
	!batch.sourceFileName
		? "Ekstre İçe Aktarma"
		: FROM_DOCUMENT.test(batch.sourceFileName)
			? "Banka belgesi"
			: batch.sourceFileName;

/** A row of a statement has a day; its time is not known. */
export const rowDay = (at: string | null) =>
	at
		? new Date(at).toLocaleDateString("tr-TR", {
				timeZone: "Europe/Istanbul",
				day: "2-digit",
				month: "2-digit",
				year: "numeric",
			})
		: "-";

export const rowAmount = (row: ImportRowDetail) =>
	row.payload && "amount" in row.payload
		? formatMoneyToTry(row.payload.amount)
		: "-";

/** The import keeps two of the classes with a shorter name. */
export const spendingClass = (code: string) =>
	SPENDING_CLASS[
		(code === "MANDATORY"
			? "MANDATORY_EXPENSE"
			: code === "DISCRETIONARY"
				? "DISCRETIONARY_SPEND"
				: code) as SpendingClass
	] ?? SPENDING_CLASS.UNCLASSIFIED;
