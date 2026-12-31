/**
 * Fixed sentences for each kind of recommendation: no language model writes
 * them. They name what the records say and where to look, and never tell the
 * owner to take a loan, to invest or to raise a limit.
 */
import type { Recommendation } from "../../api/recommendation-api";
import { CATEGORY, date, money, WHY } from "../month-close/report-text";

export const monthName = (month: string) =>
	month.split("-").reverse().join(".");

export const REASONS: Record<string, string> = {
	...WHY,
	INFLATION_NOT_ADJUSTED: "Fiyat artışları hesaba katılmadı.",
	REFUNDS_NOT_RECORDED:
		"İadeler kayıtlarda yok; geri alınan bir alışveriş tutarı yüksek gösterebilir.",
	PROVENANCE_UNKNOWN:
		"Bu paranın ne kadarının destek olduğu kayıtlardan bilinemez.",
	EMERGENCY_FUND_EMPTY: "Acil fonunda para yok; önce onu düşün.",
	MANDATORY_USUALLY_ABOVE_LIMIT:
		"Karşılaştırılan ayların çoğunda zorunlu giderin, son planındaki sınırdan yüksek. Sınırı ve giderleri birlikte gözden geçir.",
	OWN_INCOME_ENDED:
		"Bu ayların düzenli gelirlerinden biri bitti; bu yüzden hazır bir tutar yok.",
	OWN_INCOME_DOES_NOT_COVER:
		"Kendi gelirin alıştığın harcamayı karşılamıyor; bu yüzden hazır bir tutar yok.",
};

/** Each gap with what to do and where. */
export const MISSING: Record<string, { text: string; to: string }> = {
	NO_PLAN: { text: "Bu ay için ay planı yaz", to: "/month-close" },
	MONTH_NOT_CLOSED: { text: "Biten ayı kapat", to: "/month-close" },
	CLOSE_AGAIN: {
		text: "Kapanıştan sonra değişen ayı yeniden kapat",
		to: "/month-close",
	},
	UNCLASSIFIED_SPENDING: {
		text: "Sınıflanmamış harcamaları sınıfla",
		to: "/transactions",
	},
	NO_LIQUIDITY_ACCOUNT: { text: "Midas hesabını bağla", to: "/midas" },
	NO_LIVING_TARGET: {
		text: "Aylık temel yaşam giderini gir",
		to: "/midas",
	},
	UNMARKED_ACCOUNTS_HAVE_MONEY: {
		text: "Hangi hesapların kullanılabilir para olduğunu gözden geçir",
		to: "/notifications",
	},
	NO_RELIABLE_INCOME_DATE: {
		text: "Beklediğin gelirin tarihini gir",
		to: "/income",
	},
	PLANNED_CHANGE_IS_DUE: {
		text: "Günü gelen değişiklik gerçekleşti mi, yaz",
		to: "/income",
	},
};

/** What the item says, and the screen to look at. */
export function sentences(item: Recommendation): {
	title: string;
	lines: string[];
	link: { text: string; to: string } | null;
} {
	switch (item.kind) {
		case "SHORTAGE_PROJECTED":
		case "SHORTAGE_LATER": {
			const { on, minimum, days } = item.evidence;
			return {
				title: `${days} gün içinde para yetmeyebilir`,
				lines: [
					`Tahminde en düşük bakiye ${money(minimum)}${on ? `; sıfırın altına ${date(on)} günü iniyor` : ""}.`,
				],
				link: { text: "Yaklaşan ödemelere bak", to: "/" },
			};
		}
		case "SUPPORT_CEILING": {
			const { month, used, ceiling, need, remaining } = item.evidence;
			return {
				title: "Aile desteği sınırı",
				lines: [
					used && ceiling
						? `${monthName(month)} ayında ${money(used)} destek kullandın; sınırın ${money(ceiling)}.`
						: `${monthName(month)} ayında ${money(need ?? null)} destek gerekebilir; sınırdan kalan ${money(remaining ?? null)}.`,
				],
				link: { text: "Nakit görünümüne bak", to: "/" },
			};
		}
		case "INCOME_ENDING":
			return {
				title: `${item.evidence.name} geliri bitiyor`,
				lines: [
					`Son gün ${date(item.evidence.on)}.`,
					item.evidence.reserve
						? "Bu tarih için onaylı bir rezervin var."
						: "Bu tarih için onaylı bir rezerv yazılmamış.",
				],
				link: { text: "Gelirlere ve rezervlere bak", to: "/income" },
			};
		case "DATA_MISSING":
			return {
				title: "Eksik bilgi var",
				lines: ["Bunlar tamamlanınca rakamlar daha güvenilir olur."],
				link: null,
			};
		case "CLAIMS_EXCEED_MONEY":
			return {
				title: "Ayrılanlar ve borçlar paradan fazla",
				lines: [
					`Eksik ${money(item.impact)}. Hepsi bugün ödenecek demek değildir.`,
				],
				link: { text: "Hesaplara ve hedeflere bak", to: "/midas" },
			};
		case "BUDGET_EXCEEDED":
			return {
				title: `${CATEGORY[item.subject] ?? item.subject} sınırı aşıldı`,
				lines: [
					`Harcanan ${money(item.evidence.spent)}, sınır ${money(item.evidence.ceiling)}, fazlası ${money(item.impact)}.`,
				],
				link: { text: "Harcamalara bak", to: "/transactions" },
			};
		case "SUPPORT_AVOIDABLE":
			return {
				title: "Desteğin bir kısmı gerekmeyebilirdi",
				lines: [
					`${monthName(item.period)} ayında ${money(item.evidence.supportUsed)} destek kullandın.`,
					item.impact === null
						? "O ay plan olmadığı için ne kadarının gerekmediği söylenemez."
						: `İsteğe bağlı harcama sınırın içinde kalsaydı ${money(item.impact)} daha az destek yeterdi.`,
				],
				link: { text: "Harcamalara bak", to: "/transactions" },
			};
		case "SPENDING_ROSE": {
			const { name, value, usual, highest, months, cause } = item.evidence;
			const subject =
				name ||
				(CATEGORY[item.subject]
					? `${CATEGORY[item.subject]} harcama`
					: "Toplam");
			return {
				title: `${subject}: alıştığından yüksek`,
				lines: [
					`${monthName(item.period)} ayında ${money(value)}. Karşılaştırılabilen önceki ${months} ayın ortancası ${money(usual)}, en yükseği ${money(highest)}.`,
					...(cause === null
						? []
						: [
								cause === "MORE_PURCHASES"
									? "Nedeni çoğunlukla daha sık alışveriş."
									: "Nedeni çoğunlukla daha yüksek tutarlar.",
							]),
				],
				link: { text: "Harcamalara bak", to: "/transactions" },
			};
		}
		case "RECURRING_ROSE":
			return {
				title: `${item.evidence.label}: tutar yükseldi`,
				lines: [
					`Önceki ay ${money(item.evidence.before)} ödedin, ${monthName(item.period)} ayında ${money(item.evidence.amount)} ödedin.`,
				],
				link: { text: "Harcamalara bak", to: "/transactions" },
			};
		case "BUDGET_PROPOSAL": {
			const { usual, gap, latestMonth, month } = item.evidence;
			return {
				title: `${monthName(month)} için plan`,
				lines: [
					...(latestMonth
						? [`Son planın ${monthName(latestMonth)} ayına ait.`]
						: []),
					...(usual
						? [
								`Onayladığın aylarda zorunlu gider ${money(usual.mandatory.lowest)} – ${money(usual.mandatory.highest)}, ortancası ${money(usual.mandatory.median)}.`,
								`İsteğe bağlı harcama ${money(usual.discretionary.lowest)} – ${money(usual.discretionary.highest)}, ortancası ${money(usual.discretionary.median)}.`,
							]
						: []),
					...(gap ? [`Kendi gelirinle arada ${money(gap)} fark var.`] : []),
				],
				link: { text: "Planı kendim yazacağım", to: "/month-close" },
			};
		}
		case "SURPLUS_AVAILABLE":
			return {
				title: "Ayrılabilecek para var",
				lines: [
					`Bilinen yükümlülükler ve yaşam gideri düşüldükten sonra ${money(item.evidence.value)} kalıyor. Ayırıp ayırmamak senin kararın.`,
				],
				link: { text: "Hedeflere bak", to: "/goals" },
			};
	}
}
