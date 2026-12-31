/**
 * Natural Turkish Error Mapping for Credit Cards OS
 *
 * Implements Section 62:
 *   Map at minimum:
 *   CREDIT_CARD_INVALID_INPUT, CREDIT_CARD_LEDGER_ACCOUNT_INVALID,
 *   CREDIT_CARD_NOT_FOUND, CREDIT_CARD_STATEMENT_NOT_FOUND,
 *   CREDIT_CARD_PURCHASE_NOT_FOUND, CREDIT_CARD_NOT_ACTIVE,
 *   CREDIT_CARD_CONFLICT, CREDIT_CARD_REVISION_CONFLICT,
 *   CREDIT_CARD_STATEMENT_PERIOD_CONFLICT, CREDIT_CARD_STATEMENT_NOT_OPEN,
 *   CREDIT_CARD_STATEMENT_REVISION_CONFLICT, CREDIT_CARD_STATEMENT_ALREADY_PAID,
 *   CREDIT_CARD_STATEMENT_NOT_PAID, CREDIT_CARD_INSUFFICIENT_MIDAS_LIQUIDITY,
 *   CREDIT_CARD_RESERVE_CONFLICT, CREDIT_CARD_LIABILITY_SHORTFALL,
 *   CREDIT_CARD_PAYMENT_CONFLICT, CREDIT_CARD_IDEMPOTENCY_CONFLICT,
 *   CREDIT_CARD_PURCHASE_NOT_ACTIVE, CREDIT_CARD_CANNOT_ARCHIVE_WITH_LIABILITY,
 *   CREDIT_CARD_SPLIT_NOT_FOUND, CREDIT_CARD_SPLIT_NOT_ACTIVE,
 *   CREDIT_CARD_SPLIT_REVISION_CONFLICT, CREDIT_CARD_SPLIT_IDEMPOTENCY_CONFLICT,
 *   CREDIT_CARD_SPLIT_CONFLICT
 */

import { ApiError } from "./errors";

export function mapCreditCardError(err: unknown): string {
	const code =
		err instanceof ApiError
			? err.code
			: err && typeof err === "object" && "code" in err
				? String((err as { code: unknown }).code)
				: undefined;

	const message =
		err instanceof Error
			? err.message
			: err && typeof err === "object" && "message" in err
				? String((err as { message: unknown }).message)
				: undefined;

	if (code) {
		switch (code) {
			case "CREDIT_CARD_INVALID_INPUT":
				return "Girdiğiniz kart, ekstre veya harcama bilgilerini kontrol edin.";
			case "CREDIT_CARD_LEDGER_ACCOUNT_INVALID":
				return "Seçilen muhasebe hesabı bu işlem için uygun değil.";
			case "CREDIT_CARD_NOT_FOUND":
				return "Kredi kartı bulunamadı.";
			case "CREDIT_CARD_STATEMENT_NOT_FOUND":
				return "Ekstre bulunamadı.";
			case "CREDIT_CARD_PURCHASE_NOT_FOUND":
				return "Kart harcaması bulunamadı.";
			case "CREDIT_CARD_NOT_ACTIVE":
				return "Bu kart aktif değil.";
			case "CREDIT_CARD_CONFLICT":
				return "Bu ad daha önce bir kartta kullanıldı (arşivde veya eski adı olabilir). Başka bir ad yazın.";
			case "CREDIT_CARD_RECORDS_BEFORE_OPENING":
				return "Bu kartta seçtiğiniz günden önce alışveriş var; borç iki kez sayılırdı. Daha eski bir gün seçin.";
			case "CREDIT_CARD_BEFORE_OPENING":
				return "Bu alışveriş kartın başlangıç gününden önce; başlangıç borcunun içinde.";
			case "CREDIT_CARD_REVISION_CONFLICT":
				return "Kart bilgileri başka bir işlemle güncellenmiş. Lütfen sayfayı yenileyip tekrar deneyin.";
			case "CREDIT_CARD_CANNOT_ARCHIVE_WITH_LIABILITY":
				return "Bu kartın açık yükümlülüğü bulunduğu için arşivlenemiyor.";
			case "CREDIT_CARD_STATEMENT_PERIOD_CONFLICT":
				return "Bu dönem için zaten bir ekstre kaydı mevcut.";
			case "CREDIT_CARD_STATEMENT_NOT_OPEN":
				return "Bu ekstre açık durumda değil.";
			case "CREDIT_CARD_STATEMENT_REVISION_CONFLICT":
				return "Ekstre bilgileri başka bir işlemle güncellenmiş. Lütfen sayfayı yenileyip tekrar deneyin.";
			case "CREDIT_CARD_STATEMENT_ALREADY_PAID":
				return "Bu ekstre zaten ödenmiş.";
			case "CREDIT_CARD_STATEMENT_NOT_PAID":
				return "Bu ekstre henüz ödenmemiş.";
			case "CREDIT_CARD_INSUFFICIENT_MIDAS_LIQUIDITY":
				return "Midas likidite bakiyesi yetersiz.";
			case "CREDIT_CARD_RESERVE_CONFLICT":
				return "Kart rezervi tahsisinde çakışma oluştu.";
			case "CREDIT_CARD_LIABILITY_SHORTFALL":
				return "Kayıtlı kart borcu bu ekstre tutarından az. Eksik harcamaları veya kartın başlangıç borcunu girin.";
			case "CREDIT_CARD_PAYMENT_CONFLICT":
				return "Ödeme işlemi sırasında bir çakışma oluştu.";
			case "CREDIT_CARD_STATEMENT_RECONCILIATION_NOT_BALANCED":
				return "Satırların toplamı ekstre tutarına eşit değil.";
			case "CREDIT_CARD_STATEMENT_RECONCILIATION_CONFLICT":
				return "Ekstre, harcama veya mutabakat kaydı değişmiş.";
			case "CREDIT_CARD_STATEMENT_RECONCILIATION_OVERALLOCATED":
				return "Bu satırlar, diğer ekstrelerdekilerle birlikte harcama tutarını aşıyor veya bir kişinin payını geçiyor.";
			case "CREDIT_CARD_STATEMENT_RECONCILIATION_IDEMPOTENCY_CONFLICT":
				return "Bu istek daha önce farklı bilgilerle gönderilmiş.";
			case "CREDIT_CARD_IDEMPOTENCY_CONFLICT":
				return "Bu işlem daha önce farklı bilgilerle gönderilmiş. Lütfen formu gözden geçirin.";
			case "CREDIT_CARD_PURCHASE_NOT_ACTIVE":
				return "Kart harcaması aktif değil.";
			case "CREDIT_CARD_VOID_TIME_INVALID":
				return "İptal şu an yapılamıyor: kaydın zamanı sunucu saatinden ileride görünüyor. Kısa süre sonra tekrar deneyin.";
			case "CREDIT_CARD_FUTURE_DATE":
				return "İşlem zamanı gelecekte olamaz. Tarih ve saati, gerekirse cihazınızın saatini kontrol edin.";
			case "CREDIT_CARD_SPLIT_NOT_FOUND":
				return "Ortak harcama paylaşımı bulunamadı.";
			case "CREDIT_CARD_SPLIT_NOT_ACTIVE":
				return "Ortak harcama paylaşımı aktif değil.";
			case "CREDIT_CARD_SPLIT_REVISION_CONFLICT":
				return "Paylaşım bilgileri başka bir işlemle güncellenmiş. Lütfen güncel bilgileri inceleyin.";
			case "CREDIT_CARD_SPLIT_IDEMPOTENCY_CONFLICT":
				return "Paylaşım işlemi daha önce farklı bilgilerle gönderilmiş.";
			case "CREDIT_CARD_SPLIT_CONFLICT":
				return "Bu ortak harcamanın bazı paylarında tahsilat kaydı bulunduğu için değişiklik bu şekilde yapılamıyor.";
			case "PEOPLE_NOT_FOUND":
				return "Seçilen kişi bulunamadı.";
			case "MIDAS_ACCOUNT_NOT_FOUND":
				return "Midas likidite hesabı bulunamadı.";
			case "UNAUTHENTICATED":
				return "Oturum süresi doldu. Lütfen tekrar giriş yapın.";
			case "NETWORK_ERROR":
				return "İşlemin tamamlanıp tamamlanmadığı doğrulanamadı.";
			default:
				return message && !message.includes("status 500")
					? message
					: "İşlem sırasında bir hata oluştu. Lütfen tekrar deneyin.";
		}
	}
	return message && !message.includes("status 500")
		? message
		: "Beklenmeyen bir hata oluştu.";
}
