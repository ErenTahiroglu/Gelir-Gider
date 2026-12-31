/** Words shared by the period reports and the V3 month close. */
import { formatMoneyToTry } from "../../lib/money";

export const CATEGORY: Record<string, string> = {
	MANDATORY_EXPENSE: "Zorunlu",
	DISCRETIONARY_SPEND: "İsteğe bağlı",
	UNCLASSIFIED: "Sınıflanmamış",
	SHORT_TERM_PURCHASE: "Kısa vadeli hedef",
};

export const REASON: Record<string, string> = {
	RECORDS_MAY_BE_INCOMPLETE: "Rakamlar yalnız girilen kayıtlardandır.",
	NO_PLAN: "Bu ay için ay planı yoktu.",
	PLAN_REMOVED: "Ay planı kaldırılmıştı.",
	PLAN_RAISED_IN_MONTH: "Sınır ay içinde yükseltildi.",
	UNCLASSIFIED_SPENDING: "Sınıflanmamış harcama var.",
	SPLIT_UNRESOLVED: "Bir paylaşım okunamadı; tutarın tamamı sana yazıldı.",
	FAMILY_RECORDS_START_LATER:
		"Aile ödemesi kayıtları dönemin başını kapsamıyor; önceki günler bilinmiyor.",
	FAMILY_RECORDS_NOT_CONFIRMED:
		"Aile ödemesi kayıtlarının tam olduğu doğrulanmadı.",
	PAYMENT_REOPENED_LATER: "Bu gün yapılan bir ödeme sonradan geri alındı.",
	CONTEXT_CURRENCY_NOT_TRY:
		"Günlük hayatın başka bir para biriminde; rakamlar yalnız TL kayıtlardandır.",
	NOT_COUNTED_CONSUMPTION_EXISTS:
		"Bu ayda puanla ödenen bir alışveriş veya kart ücreti ya da faizi var; tutarlara girmiyor.",
	SUPPORT_ROLE_MISSING: "Bir aile desteğinin türü belirtilmemiş.",
};

export const money = (value: string | null) =>
	value === null ? "—" : formatMoneyToTry(value);
export const date = (day: string) => day.split("-").reverse().join(".");
export const moment = (instant: string) =>
	new Date(instant).toLocaleString("tr-TR", {
		timeZone: "Europe/Istanbul",
		dateStyle: "short",
		timeStyle: "short",
	});
