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
	SUPPORT_ROLE_MISSING: "Türü seçilmemiş aile desteği var.",
	SUPPORT_CEILING_CHANGED_IN_MONTH:
		"Aile desteği tavanı ay içinde değişti; ay, son geçerli tavanla karşılaştırıldı.",
};

/** Also for figures of money and time. */
export const WHY: Record<string, string> = {
	...REASON,
	FORECAST: "Gelir tarihi ve yaşam gideri tahmindir.",
	NO_MONEY_ACCOUNT: "Kayıtlı bir para hesabı yok.",
	NO_LIQUIDITY_ACCOUNT: "Midas hesabı bağlı değil.",
	NO_LIVING_TARGET: "Temel yaşam hedefi girilmemiş.",
	NO_RELIABLE_INCOME_DATE:
		"Önümüzde tarihi belli bir gelir yok; paranın ne kadar süre yeteceği bilinmiyor.",
	UNMARKED_ACCOUNTS_HAVE_MONEY:
		"Kullanılabilir para olarak işaretlenmemiş hesaplarda para var; sayılmadı.",
	UNMARKED_ACCOUNT_BELOW_ZERO:
		"Sayılmayan bir hesap sıfırın altında görünüyor; eksik bir kayıt olabilir.",
	MONEY_RECORDS_START_LATER:
		"Bir hesaptaki paranın kaydı bu dönemin başından sonra başlıyor; önceki günler bilinmiyor.",
	STATEMENTS_ENTERED_BY_HAND: "Ekstre tutarları elle girildi.",
	STATEMENT_EXCEEDS_RECORDED_DEBT: "Bir ekstre, kayıtlı kart borcundan yüksek.",
	RESERVE_MAY_BE_COUNTED_TWICE:
		"Onaylı bir rezerv hangi havuzda durduğunu söylemiyor; aynı para iki kez düşülmüş olabilir.",
	TRANSITION_WITHOUT_RESERVE:
		"Bir geçiş dönemindesin ama onaylı rezerv yazılmamış.",
	RECORDS_CHANGED_SINCE_CLOSE:
		"Kapanıştan sonra kayıt eklendi veya değişti; onayın bu kaydı kapsamıyor.",
	RULE_CHANGED_SINCE_CLOSE:
		"Kapanıştan sonra hesaplama kuralı değişti; kayıtlar da değişmiş olabilir.",
	OPENING_NOT_STATED:
		"Sayılan bir hesabın açılış bakiyesi yazılmamış; başlangıçta para varsa bu rakam yanlıştır.",
	RECORDS_BEFORE_OPENING:
		"Sayılan bir hesapta açılış bakiyesinden önceye ait kayıt var; bakiye bu kaydı zaten içeriyor olabilir.",
	INSTALLMENTS_MISSING: "Taksit satırı eksik harcama var.",
	ROWS_EXCEED_CARD_DEBT:
		"Taksit satırları kartın ekstresiz borcundan büyük; borç kadarı sayıldı.",
	ACCOUNTS_AS_RECORDED: "Hesap bakiyeleri kayıtlara göredir.",
	CARD_DEBT_DATE_ESTIMATED:
		"Ekstresi girilmemiş kart borcu, kartın sonraki ödeme gününde sayıldı (tahmin).",
	OPENING_BALANCE_WITHOUT_ROWS:
		"Açılış borcundaki taksitler satır olarak bilinmiyor.",
	ONLY_MIDAS_COUNTED: "Yalnız Midas hesabı sayılır.",
	FAMILY_MONEY_HELD: "Aileye ait, sizde duran para düşüldü.",
	DEBT_WITHOUT_DUE_DATE: "Vadesi olmayan borç tümüyle düşülür.",
	EXPECTED_INCOME_WITHOUT_DATE: "Tarihi olmayan beklenen gelir sayılmaz.",
	INCOME_OVERDUE: "Geciken beklenen gelir sayılmaz.",
	NO_RECURRING_INCOME_AMOUNT: "Düzenli gelir tutarı girilmemiş.",
	SOURCE_WITHOUT_AMOUNT: "Bir gelir kaynağının tutarı yok.",
	INCOME_ENDS_SOON: "Bir gelir kaynağın yakında bitiyor.",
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
