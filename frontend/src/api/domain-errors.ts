import { registerDomainErrorMessages } from "./errors";

const CHANGED =
	"Kayıt başka bir işlemle değişti. Sayfayı yenileyip tekrar deneyin.";
const WRONG_STATE =
	"Kayıt bu işlem için uygun durumda değil. Sayfayı yenileyin.";
const NOT_THERE = "Kayıt bulunamadı.";
const OTHER_REQUEST =
	"Bu istek farklı bilgilerle daha önce gönderildi. Sayfayı yenileyin.";

export const DOMAIN_ERROR_MESSAGES: Record<string, string> = {
	CASH_FLOW_INVALID_INPUT: "Nakit akışı isteği geçersiz.",
	MANUAL_EXPENSE_INVALID_INPUT: "Girdiğiniz bilgileri kontrol edin.",
	MANUAL_EXPENSE_NOT_FOUND: "Harcama kaydı bulunamadı.",
	MANUAL_EXPENSE_REVISION_CONFLICT:
		"Bu harcama başka bir işlemle güncellendi. Son hali yüklendi.",
	MANUAL_EXPENSE_IDEMPOTENCY_CONFLICT:
		"Bu işlem daha önce farklı bilgilerle gönderilmiş. Lütfen formu gözden geçirin.",
	MANUAL_EXPENSE_ALREADY_VOID: "Bu harcama zaten iptal edilmiş.",
	MANUAL_EXPENSE_CONFLICT: "Çakışma oluştu. Lütfen tekrar deneyin.",
	CREDIT_CARD_INVALID_INPUT:
		"Girdiğiniz kart, ekstre veya harcama bilgilerini kontrol edin.",
	CREDIT_CARD_NOT_FOUND: "Kredi kartı bulunamadı.",
	CREDIT_CARD_NOT_ACTIVE: "Bu kart aktif değil.",
	CREDIT_CARD_FUTURE_DATE:
		"İşlem zamanı gelecekte olamaz. Tarih ve saati, gerekirse cihazınızın saatini kontrol edin.",
	CREDIT_CARD_OPENING_BALANCE_CONFLICT:
		"Bu kartın başlangıç borcu daha önce yazılmış. Sayfayı yenileyin.",
	CREDIT_CARD_RECORDS_BEFORE_OPENING:
		"Bu kartta seçtiğiniz günden önce alışveriş var; borç iki kez sayılırdı. Daha eski bir gün seçin.",
	CREDIT_CARD_BEFORE_OPENING:
		"Bu alışveriş kartın başlangıç gününden önce; başlangıç borcunun içinde.",
	CREDIT_CARD_CONFLICT:
		"Bu ad daha önce bir kartta kullanıldı (arşivde veya eski adı olabilir). Başka bir ad yazın.",
	CREDIT_CARD_INVALID_STATE:
		"Kart kaydı bu işlem için uygun durumda değil. Sayfayı yenileyin.",
	CREDIT_CARD_LEDGER_ACCOUNT_INVALID:
		"Seçilen hesap bu işlem için uygun değil.",
	LEDGER_ACCOUNT_ARCHIVED: "Bu hesap arşivlenmiş. Başka bir hesap seçin.",
	CREDIT_CARD_REVISION_CONFLICT:
		"Kart bilgileri başka bir işlemle güncellenmiş. Lütfen sayfayı yenileyip tekrar deneyin.",
	CREDIT_CARD_IDEMPOTENCY_CONFLICT:
		"Bu işlem daha önce farklı bilgilerle gönderilmiş. Lütfen formu gözden geçirin.",
	CREDIT_CARD_PURCHASE_NOT_FOUND: "Kart harcaması bulunamadı.",
	CREDIT_CARD_PURCHASE_NOT_ACTIVE: "Bu kart harcaması iptal edilmiş.",
	CREDIT_CARD_PAYMENT_CONFLICT:
		"Bu borcun ödenmiş kısmı var; bu değişiklik ödemeyle çelişiyor.",
	CREDIT_CARD_LIABILITY_SHORTFALL:
		"Kayıtlı kart borcu bu ekstre tutarından az. Eksik harcamaları veya kartın başlangıç borcunu girin.",
	PURCHASE_HAS_REFUND:
		"Bu kayıttan iade yapılmış. Önce harcamanın sayfasında iadeyi geri alın, sonra değiştirin.",
	REFUND_INVALID_INPUT: "İade bilgilerini kontrol edin.",
	REFUND_ACCOUNT_INVALID:
		"İade bu hesaba veya karta yazılamaz; hesap veya kart arşivlenmiş olabilir.",
	REFUND_PURCHASE_NOT_FOUND: "Harcama bulunamadı veya iptal edilmiş.",
	REFUND_NOT_FOUND: "İade bulunamadı.",
	REFUND_TOO_MUCH:
		"İade, harcamadan veya bir kişinin payından geriye kalandan fazla olamaz.",
	REFUND_BEFORE_PURCHASE:
		"İade günü, harcamadan veya paylaşımından önce olamaz.",
	REFUND_SPLIT_UNRESOLVED:
		"Harcamanın paylaşımı okunamadı. Önce paylaşımı düzeltin.",
	REFUND_PERSON_ARCHIVED:
		"Paylaşımdaki bir kişi arşivde, hesabı değişemez. Yeni iadede payları kendiniz yazın ve onun payını boş bırakın; onun payı olan bir iade geri alınamaz.",
	REFUND_SHARE_ALREADY_PAID:
		"Bu iadeden doğan borcunuz kişiye ödenmiş. Önce o ödemeyi geri alın.",
	REFUND_ACCOUNT_SHORT:
		"Bu para Midas hesabında bir hedefe veya rezerve ayrılmış. Önce onu serbest bırakın.",
	REFUND_ALREADY_VOID: "Bu iade zaten geri alınmış.",
	REFUND_REVISION_CONFLICT: CHANGED,
	REFUND_IDEMPOTENCY_CONFLICT: OTHER_REQUEST,
	INSTALLMENT_INVALID_INPUT: "Taksit satırları geçersiz.",
	INSTALLMENT_NOT_FOUND: "Kart harcaması bulunamadı.",
	INSTALLMENT_PURCHASE_VOID: "Harcama iptal edilmiş.",
	INSTALLMENT_REVISION_CONFLICT: "Taksit satırları başka yerden değişmiş.",
	INSTALLMENT_IDEMPOTENCY_CONFLICT: "Bu istek başka bilgilerle gönderilmişti.",
	HISTORY_INVALID_INPUT: "Liste bilgileri geçersiz.",
	HISTORY_NOT_FOUND: "Liste bulunamadı.",
	HISTORY_CUTOVER_REQUIRED: "Önce bu hesabın kesme tarihini kaydedin.",
	HISTORY_REVISION_CONFLICT:
		"Kayıt başka yerde değişti. Sayfayı yenileyip tekrar deneyin.",
	HISTORY_IDEMPOTENCY_CONFLICT: "Aynı istek farklı bilgilerle gönderildi.",
	HISTORY_ALREADY_WITHDRAWN: "Bu liste zaten geri çekilmiş.",
	HISTORY_OVERLAP_NOT_CONFIRMED:
		"Bu günlerde başka liste var. Listeleri yeniden okuyup onaylayın.",
	CONTEXT_INVALID_INPUT: "Kayıt bilgileri geçersiz.",
	CONTEXT_NOT_FOUND: "Kayıt bulunamadı.",
	CONTEXT_ALREADY_EXISTS:
		"Bu gelir için zaten bir bitiş kaydı var. Onu düzeltin.",
	CONTEXT_ALREADY_VOID: "Bu kayıt zaten iptal edilmiş.",
	CONTEXT_REVISION_CONFLICT: "Kayıt başka yerde değişti. Yeniden açın.",
	CONTEXT_IDEMPOTENCY_CONFLICT:
		"Bu istek daha önce farklı bilgiyle gönderildi.",
	CONTEXT_CONFLICTS_WITH_INCOME:
		"Bu tarihten sonra alınmış veya beklenen gelir var.",
	FAMILY_CONSUMPTION_INVALID_INPUT: "Harcama bilgileri geçersiz.",
	FAMILY_CONSUMPTION_NOT_FOUND: "Kayıt bulunamadı.",
	FAMILY_CONSUMPTION_FUTURE_DATE: "Harcama tarihi gelecekte olamaz.",
	FAMILY_CONSUMPTION_HAS_REPAYMENTS:
		"Bu harcama için geri ödeme kaydı var. Önce onu geri alın.",
	MONTH_CLOSE_V3_INVALID_INPUT: "Kapanış bilgileri geçersiz.",
	MONTH_CLOSE_V3_NOT_ENDED: "Bu ay henüz bitmedi.",
	MONTH_CLOSE_V3_REVISION_CONFLICT:
		"Bu ay başka bir yerde yeniden kapatılmış. Güncel hali okundu; yeniden deneyin.",
	MONTH_CLOSE_V3_IDEMPOTENCY_CONFLICT:
		"Bu istek farklı bilgilerle daha önce gönderildi. Sayfayı yenileyin.",
	RECOMMENDATION_INVALID_INPUT: "Yanıt geçersiz.",
	RECOMMENDATION_CHANGED:
		"Bu öneri artık geçerli değil; kayıtlar değişti. Liste yenilendi.",
	RECOMMENDATION_REVISION_CONFLICT:
		"Bu öneriye başka bir yerde yanıt verildi. Liste yenilendi.",
	RECOMMENDATION_IDEMPOTENCY_CONFLICT:
		"Aynı işlem başka bilgilerle gönderildi. Yeniden deneyin.",
	OWN_MONEY_INVALID_INPUT: "Hesap kaydı bilgileri geçersiz.",
	OWN_MONEY_NOT_FOUND: "Kayıt bulunamadı.",
	OWN_MONEY_ALREADY_OPENED:
		"Bu hesabın açılış bakiyesi zaten var. Değiştirmek için önce onu geri alın.",
	OWN_MONEY_RECORDS_BEFORE_OPENING:
		"Bu hesapta seçtiğiniz günden önce kayıt var. Daha eski bir gün seçin.",
	OWN_MONEY_BEFORE_OPENING:
		"Bu gün, hesabın açılış bakiyesinden önce. O bakiye bu hareketi zaten içerir.",
	OWN_MONEY_ACCOUNT_SHORT:
		"Hesaptaki serbest bakiye yetmiyor; paranın bir kısmı ayrılmış durumda.",
	OWN_MONEY_ALREADY_VOID: "Bu kayıt zaten geri alınmış.",
	OWN_MONEY_REVISION_CONFLICT:
		"Kayıt başka bir yerde değişmiş. Listeyi yenileyip tekrar deneyin.",
	OWN_MONEY_IDEMPOTENCY_CONFLICT:
		"Bu istek farklı bilgilerle daha önce gönderildi. Sayfayı yenileyin.",
	FAMILY_MONEY_INVALID_INPUT: "Geri ödeme bilgileri geçersiz.",
	FAMILY_MONEY_NOT_FOUND: "Kayıt bulunamadı.",
	FAMILY_MONEY_EXCEEDS_PURCHASE: "Tutar, harcamanın kalanından fazla.",
	FAMILY_MONEY_NOT_HELD: "Tutar, o gün sizde duran aile parasından fazla.",
	FAMILY_MONEY_ALREADY_PASSED_ON:
		"Bu paranın aileye verildiği kaydı önce geri alın.",
	FAMILY_MONEY_ACCOUNT_SHORT:
		"Hesaptaki serbest bakiye yetmiyor. Ayrılmış bir tutarı serbest bırakın veya başka hesap seçin.",
	FAMILY_MONEY_ALREADY_VOID: "Bu kayıt zaten geri alınmış.",
	FAMILY_MONEY_REVISION_CONFLICT:
		"Kayıt başka bir yerde değişmiş. Listeyi yenileyip tekrar deneyin.",
	FAMILY_MONEY_IDEMPOTENCY_CONFLICT:
		"Bu istek farklı bilgilerle daha önce gönderildi. Sayfayı yenileyin.",
	FAMILY_CONSUMPTION_ALREADY_VOID: "Bu kayıt zaten iptal edilmiş.",
	FAMILY_CONSUMPTION_REVISION_CONFLICT:
		"Kayıt başka bir yerde değişmiş. Listeyi yenileyip tekrar deneyin.",
	FAMILY_CONSUMPTION_IDEMPOTENCY_CONFLICT:
		"Bu istek farklı bilgilerle daha önce gönderildi. Sayfayı yenileyin.",
	// Enrolment and device codes. Only the server sends them, so they need not
	// be in the startup bundle: apiFetch loads this module before any ApiError.
	BOOTSTRAP_ALREADY_COMPLETED: "İlk kurulum zaten daha önce tamamlanmış.",
	ENROLLMENT_GRANT_INVALID:
		"Kayıt izni geçersiz. Lütfen işlemi baştan başlatın.",
	ENROLLMENT_GRANT_EXPIRED:
		"Kayıt izninin süresi doldu. Lütfen işlemi baştan başlatın.",
	CREDENTIAL_ALREADY_REGISTERED: "Bu Passkey zaten kayıtlı.",
	INVALID_DEVICE_NAME: "Geçersiz cihaz adı. Lütfen geçerli bir ad girin.",
	INVALID_DISPLAY_NAME: "Geçersiz kullanıcı adı. Lütfen geçerli bir ad girin.",

	PEOPLE_INVALID_INPUT:
		"Girilen bilgiler geçersiz. Lütfen alanları kontrol edin.",
	PEOPLE_LEDGER_ACCOUNT_INVALID:
		"Seçilen hesap geçerli değil veya bu işlem için uygun değil.",
	PEOPLE_NOT_FOUND: "Kişi kaydı bulunamadı.",
	PEOPLE_NOT_ACTIVE: "Bu kişi kaydı aktif değil veya arşivlenmiş.",
	PEOPLE_REVISION_CONFLICT:
		"Kişi bilgileri başka bir işlem tarafından güncellendi. Lütfen sayfayı yenileyip tekrar deneyin.",
	PEOPLE_OBLIGATION_NOT_FOUND: "Borç/alacak kaydı bulunamadı.",
	PEOPLE_OBLIGATION_NOT_ACTIVE:
		"Bu borç/alacak kaydı aktif değil veya kapatılmış.",
	PEOPLE_OBLIGATION_REVISION_CONFLICT:
		"Borç/alacak kaydı başka bir işlem tarafından güncellendi. Lütfen sayfayı yenileyip tekrar deneyin.",
	PEOPLE_OBLIGATION_SETTLEMENT_CONFLICT:
		"Bu borç/alacak için daha önce ödeme kaydı bulunduğu için bu değişiklik yapılamıyor.",
	PEOPLE_OBLIGATION_OVERSETTLEMENT:
		"Ödeme tutarı kalan borç/alacak tutarından fazla olamaz.",
	PEOPLE_OBLIGATION_SPLIT_MANAGED:
		"Bu alacak kart harcaması bölüşümünden oluşturuldu. Tutarı değiştirmek için ilgili ortak harcamayı düzenleyin.",
	PEOPLE_PERSON_HAS_OUTSTANDING_BALANCE:
		"Bu kişide açık borç/alacak bulunduğu için arşivlenemiyor.",
	PEOPLE_SETTLEMENT_NOT_FOUND: "Ödeme kaydı bulunamadı.",
	PEOPLE_SETTLEMENT_NOT_ACTIVE:
		"Bu ödeme kaydı aktif değil veya iptal edilmiş.",
	PEOPLE_IDEMPOTENCY_CONFLICT:
		"Bu işlem daha önce farklı bilgilerle gönderilmiş. Lütfen işlemi yenileyin.",
	PEOPLE_NO_OPEN_RECEIVABLES:
		"Bu kişinin tahsil edilecek açık alacağı bulunmuyor.",

	// Short-Term Goals
	SHORT_TERM_GOAL_INVALID_INPUT:
		"Girilen hedef bilgileri geçersiz. Lütfen alanları kontrol edin.",
	SHORT_TERM_GOAL_NOT_FOUND: "Kısa vadeli hedef bulunamadı.",
	SHORT_TERM_GOAL_NOT_ACTIVE: "Bu hedef aktif durumda değil.",
	SHORT_TERM_GOAL_NON_ZERO_BALANCE:
		"Bu hedefte ayrılmış para bulunduğu için işlem tamamlanamaz. Önce bakiyeyi serbest bırakın.",
	SHORT_TERM_GOAL_BALANCE_NOT_ZERO:
		"Bu hedefte ayrılmış para bulunduğu için işlem tamamlanamaz. Önce bakiyeyi serbest bırakın.",
	SHORT_TERM_GOAL_BUCKET_NOT_FOUND: "Hedefe ait Midas bütçe havuzu bulunamadı.",
	SHORT_TERM_GOAL_MIDAS_ACCOUNT_NOT_FOUND:
		"Midas likidite hesabı bulunamadı. Lütfen önce Midas hesabını bağlayın.",
	SHORT_TERM_GOAL_MAX_BUDGET_EXCEEDED:
		"Toplam hedef birikimi belirlenen azami bütçeyi aşamaz.",
	SHORT_TERM_GOAL_PRIORITY_COLLISION:
		"Hedef öncelik sıralamasında çakışma oluştu. Lütfen güncel listeyi inceleyip tekrar sıralayın.",
	SHORT_TERM_GOAL_PRIORITY_MISMATCH:
		"Hedef öncelik sıralamasında çakışma oluştu. Lütfen güncel listeyi inceleyip tekrar sıralayın.",
	SHORT_TERM_GOAL_PRIORITY_CONFLICT:
		"Hedef öncelik sıralamasında çakışma oluştu. Lütfen güncel listeyi inceleyip tekrar sıralayın.",
	SHORT_TERM_GOAL_REVISION_CONFLICT:
		"Hedef bilgileri başka bir işlem tarafından güncellendi. Lütfen sayfayı yenileyip tekrar deneyin.",
	SHORT_TERM_GOAL_INSUFFICIENT_FREE_BALANCE:
		"Midas serbest bakiyeniz bu fonlama için yetersiz.",
	SHORT_TERM_GOAL_INSUFFICIENT_BALANCE:
		"Hedef havuzunda çekilmek istenen tutarda bakiye bulunmuyor.",
	SHORT_TERM_GOAL_IDEMPOTENCY_CONFLICT:
		"Bu işlem daha önce farklı bilgilerle gönderilmiş. Lütfen işlemi yenileyin.",

	// Midas
	BUDGET_INVALID_INPUT: "Girilen bütçe bilgisi geçersiz.",
	BUDGET_CLASSIFICATION_TARGET_NOT_FOUND: "Kayıt bulunamadı.",
	BUDGET_CLASSIFICATION_INVALID_TARGET:
		"Bu kayda bu sınıflandırma uygulanamaz.",
	SHORT_TERM_GOAL_TARGET_DATE_REQUIRED:
		"Tarihe bağlı zorunlu alım hedefinin tarihi silinemez. Önce hedefin amacını değiştirin.",
	BUDGET_GOAL_TARGET_DATE_REQUIRED:
		"Bu amaç için önce hedefe bir tarih ekleyin.",
	BUDGET_REVISION_CONFLICT:
		"Bu kayıt başka bir işlemle değişti. Güncel değeri kontrol edip yeniden deneyin.",
	BUDGET_IDEMPOTENCY_CONFLICT:
		"Aynı istek farklı bilgilerle daha önce gönderilmiş.",
	MIDAS_INVALID_INPUT: "Girilen Midas bilgileri geçersiz.",
	MIDAS_ACCOUNT_NOT_FOUND: "Midas likidite hesabı bulunamadı.",
	MIDAS_ACCOUNT_CONFLICT: "Bu kullanıcı için zaten bir Midas hesabı bağlı.",
	MIDAS_LEDGER_ACCOUNT_INVALID:
		"Seçilen kasa/banka hesabı Midas likidite hesabı için uygun değil.",
	MIDAS_BUCKET_NOT_FOUND: "İlgili Midas havuzu bulunamadı.",
	MIDAS_BUCKET_CONFLICT:
		"Bu isim veya koda sahip bir Midas havuzu zaten mevcut.",
	MIDAS_INSUFFICIENT_FREE_BALANCE:
		"Midas serbest / dağıtılmamış bakiyesi yetersiz.",
	MIDAS_INSUFFICIENT_BUCKET_BALANCE: "Havuz bakiyesi bu aktarım için yetersiz.",
	MIDAS_IDEMPOTENCY_CONFLICT:
		"Bu transfer daha önce farklı bilgilerle gönderilmiş. Lütfen işlemi yenileyin.",
	MIDAS_TRANSFER_NOT_FOUND: "Midas transfer kaydı bulunamadı.",
	MIDAS_TRANSFER_ALREADY_REVERSED:
		"Bu transfer kaydı daha önce tersine çevrilmiş.",
	MIDAS_BUCKET_INACTIVE: "Bu Midas havuzu aktif değil.",
	MIDAS_BUCKET_CAP_EXCEEDED: "Havuz için belirlenen azami limit aşılıyor.",
	MIDAS_LONG_TERM_BUCKET_RESTRICTED:
		"Uzun vadeli yatırım havuzuna genel transfer yapılamaz. Lütfen Uzun Vadeli Görevler akışını kullanın.",

	// Long-Term
	LONG_TERM_INVALID_INPUT: "Girilen uzun vadeli görev bilgileri geçersiz.",
	LONG_TERM_TASK_NOT_FOUND: "Uzun vadeli yatırım görevi bulunamadı.",
	LONG_TERM_TASK_NOT_PENDING: "Bu görev bekleme durumunda değil.",
	LONG_TERM_TASK_NOT_SENT: "Bu görev gönderildi durumunda değil.",
	LONG_TERM_TASK_CANCELLED:
		"Bu görev iptal edilmiş ve üzerinde işlem yapılamaz.",
	LONG_TERM_REVISION_CONFLICT:
		"Görev başka bir işlem tarafından güncellendi. Lütfen sayfayı yenileyip tekrar deneyin.",
	LONG_TERM_IDEMPOTENCY_CONFLICT:
		"Bu görev işlemi daha önce farklı bilgilerle gönderilmiş. Lütfen işlemi yenileyin.",
	LONG_TERM_INSUFFICIENT_UNALLOCATED:
		"Midas serbest bakiyesi bu görev tutarını karşılamak için yetersiz.",

	// Income (F8)
	INCOME_INVALID_INPUT:
		"Girilen gelir bilgileri geçersiz. Lütfen alanları kontrol edin.",
	INCOME_SOURCE_NOT_FOUND: "Gelir kaynağı bulunamadı.",
	INCOME_SOURCE_ARCHIVED:
		"Bu gelir kaynağı arşivlenmiş ve üzerinde işlem yapılamaz.",
	INCOME_SOURCE_IN_USE:
		"Bu kaynağı uygulama kullanıyor; değiştirilemez ve arşivlenemez.",
	INCOME_SOURCE_CODE_CONFLICT:
		"Bu adla bir gelir kaynağı zaten var (arşivde olabilir). Başka bir ad yazın.",
	INCOME_LEDGER_ACCOUNT_INVALID:
		"Seçilen muhasebe hesabı gelir kaynağı için uygun değil.",
	INCOME_DESTINATION_ACCOUNT_INVALID:
		"Seçilen kasa/banka hesabı tahsilat için uygun değil.",
	INCOME_ENTITLEMENT_NOT_FOUND: "Beklenen gelir kaydı bulunamadı.",
	INCOME_ENTITLEMENT_PERIOD_CONFLICT:
		"Bu gelir kaynağı için bu döneme ait beklenen gelir zaten mevcut.",
	INCOME_ENTITLEMENT_REVISION_CONFLICT:
		"Beklenen gelir bilgileri başka bir işlem tarafından güncellendi. Lütfen sayfayı yenileyip tekrar deneyin.",
	INCOME_ENTITLEMENT_ALREADY_VOIDED: "Bu beklenen gelir zaten iptal edilmiş.",
	INCOME_RECEIPT_NOT_FOUND: "Gerçekleşen gelir tahsilat kaydı bulunamadı.",
	INCOME_RECEIPT_REVISION_CONFLICT:
		"Tahsilat bilgileri başka bir işlem tarafından güncellendi. Lütfen sayfayı yenileyip tekrar deneyin.",
	INCOME_RECEIPT_ALREADY_VOIDED: "Bu tahsilat kaydı zaten iptal edilmiş.",
	INCOME_SETTLEMENT_NOT_FOUND: "Henüz beklenen gelir eşleştirmesi yapılmadı.",
	INCOME_SETTLEMENT_CONFLICT:
		"Bu beklenen gelir bir tahsilatla eşleştirildiği için doğrudan iptal edilemiyor. Önce tahsilat eşleştirmesini düzeltin.",
	INCOME_SETTLEMENT_ALREADY_EXISTS:
		"Bu tahsilat için zaten bir eşleştirme kaydı mevcut.",
	INCOME_SETTLEMENT_REVISION_CONFLICT:
		"Eşleştirme bilgileri başka bir işlem tarafından güncellendi. Lütfen güncel durumu kontrol edin.",
	INCOME_IDEMPOTENCY_CONFLICT:
		"Bu işlem daha önce farklı bilgilerle gönderilmiş. Lütfen işlemi yenileyin.",

	// Month Close (F8)
	MONTH_CLOSE_INVALID_INPUT: "Dönem kapatma parametreleri geçersiz.",
	MONTH_CLOSE_PERIOD_NOT_ENDED:
		"Bu dönem henüz tamamlanmadığı için kapatılamaz.",
	MONTH_CLOSE_BUDGET_PLAN_NOT_FOUND:
		"Bu dönem için bütçe planı bulunamadı. Dönem kapatılamaz.",
	MONTH_CLOSE_BUDGET_PLAN_NOT_ACTIVE: "Bu döneme ait bütçe planı aktif değil.",
	MONTH_CLOSE_UNCLASSIFIED_EXPENSES:
		"Bu dönemde sınıflandırılmamış harcamalar var. Lütfen önce hareketleri kategorize edin.",
	MONTH_CLOSE_MIDAS_NOT_FOUND:
		"Midas likidite hesabı bulunamadı. Lütfen Midas hesabınızı bağlayın.",
	MONTH_CLOSE_INSUFFICIENT_LIQUIDITY:
		"Midas serbest bakiye kapanış aktarımı için yeterli değil.",
	MONTH_CLOSE_STALE_PROPOSAL:
		"Kapanış verileri siz incelerken değişti. Güncel öneri yeniden yüklendi; lütfen tekrar kontrol edin.",
	MONTH_CLOSE_ALREADY_CLOSED: "Bu dönem daha önce tamamlandı.",
	MONTH_CLOSE_IDEMPOTENCY_CONFLICT:
		"Bu kapanış işlemi daha önce farklı bilgilerle gönderilmiş. Lütfen işlemi yenileyin.",
	MONTH_CLOSE_NOT_FOUND:
		"Bu döneme ait tamamlanmış bir kapanış kaydı bulunamadı.",

	// Imports (F9)
	IMPORT_INVALID_INPUT: "İçe aktarma verileri veya parametreleri geçersiz.",
	IMPORT_BATCH_NOT_FOUND: "İçe aktarma grubu bulunamadı.",
	IMPORT_ROW_NOT_FOUND: "İçe aktarılan satır kaydı bulunamadı.",
	IMPORT_REVISION_CONFLICT:
		"Satır durumu başka bir işlem tarafından güncellendi. Lütfen güncel durumu kontrol edin.",
	IMPORT_IDEMPOTENCY_CONFLICT:
		"Bu işlem daha önce farklı bilgilerle gönderilmiş. Lütfen işlemi yenileyin.",
	IMPORT_NEEDS_REVIEW:
		"Bu satırın uygulanabilmesi için kart veya gelir eşleştirmelerinin tamamlanması gerekiyor.",
	IMPORT_POSSIBLE_DUPLICATE:
		"Bu satıra benzeyen bir kayıt sonradan eklenmiş. Satırı açıp eşleştirmesini yeniden kaydedin; ne yapılacağı size sorulur.",
	IMPORT_EXACT_DUPLICATE:
		"Bu kayıt daha önce içe aktarılmış aynı işlemle eşleşiyor.",
	IMPORT_UNSUPPORTED_RECORD:
		"Bu işlem türü henüz sistem tarafından desteklenmiyor.",
	IMPORT_TARGET_NOT_FOUND:
		"Eşleştirilmek istenen hedef işlem kaydı bulunamadı.",
	IMPORT_TARGET_MISMATCH: "Seçilen hedef işlem bilgileri bu satırla uyuşmuyor.",
	IMPORT_MISSING_CARD_MAPPING:
		"Bu kart harcaması için geçerli bir kredi kartı seçilmelidir.",
	IMPORT_MISSING_INCOME_MAPPING:
		"Bu gelir tahsilatı için gelir kaynağı ve tahsilat hesabı seçilmelidir.",
	IMPORT_MISSING_EXPENSE_MAPPING:
		"Bu harcama için gerekli kategori veya hesap eşleştirmesi eksik.",
	IMPORT_INVALID_STATE: "Satırın mevcut durumu bu işlem için uygun değil.",

	// Notifications (F9)
	NOTIFICATION_INVALID_INPUT:
		"Bildirim parametreleri veya abonelik bilgileri geçersiz.",
	NOTIFICATION_SUBSCRIPTION_NOT_FOUND: "Bildirim aboneliği bulunamadı.",
	NOTIFICATION_SUBSCRIPTION_DISABLED:
		"Bu bildirim aboneliği zaten devre dışı bırakılmış.",
	NOTIFICATION_REVISION_CONFLICT:
		"Abonelik durumu güncellendi. Lütfen sayfayı yenileyip tekrar deneyin.",
	NOTIFICATION_IDEMPOTENCY_CONFLICT:
		"Bu abonelik işlemi daha önce farklı bilgilerle gönderilmiş. Lütfen işlemi yenileyin.",
	NOTIFICATION_EVENT_NOT_FOUND: "Bildirim kaydı bulunamadı.",
	NOTIFICATION_PUSH_CONFIG_INVALID:
		"Bildirim servisiyle iletişim kurulamadı. Lütfen daha sonra tekrar deneyin.",
	NOTIFICATION_PUSH_DELIVERY_FAILED:
		"Bildirim servisiyle iletişim kurulamadı. Lütfen daha sonra tekrar deneyin.",

	// Ledger
	LEDGER_ACCOUNT_CODE_CONFLICT:
		"Bu ad daha önce kullanıldı (adı değişmiş veya arşivde olabilir). Başka bir ad yazın.",
	LEDGER_ACCOUNT_HAS_BALANCE:
		"Bu hesapta para var. Önce parayı başka bir hesaba aktarın, sonra arşivleyin.",
	LEDGER_ACCOUNT_IN_USE:
		"Bu hesap Midas veya bir kart için kullanılıyor; arşivlenemez.",
	SPENDING_CATEGORY_CONFLICT:
		"Bu adla bir kategori zaten var veya kategori arşivde. Listeye bakın.",
	SPENDING_CATEGORY_NOT_FOUND: "Kategori bulunamadı.",
	SPENDING_CATEGORY_INVALID_INPUT: "Kategori bilgileri geçersiz.",
	LEDGER_INVALID_INPUT: "Girilen hesap bilgileri geçersiz.",

	// Codes of card screens and of the shared services
	CREDIT_CARD_STATEMENT_NOT_FOUND: "Ekstre bulunamadı.",
	CREDIT_CARD_CANNOT_ARCHIVE_WITH_LIABILITY:
		"Bu kartın açık yükümlülüğü bulunduğu için arşivlenemiyor.",
	CREDIT_CARD_STATEMENT_PERIOD_CONFLICT:
		"Bu dönem için zaten bir ekstre kaydı mevcut.",
	CREDIT_CARD_STATEMENT_NOT_OPEN: "Bu ekstre açık durumda değil.",
	CREDIT_CARD_STATEMENT_REVISION_CONFLICT:
		"Ekstre bilgileri başka bir işlemle güncellenmiş. Lütfen sayfayı yenileyip tekrar deneyin.",
	CREDIT_CARD_STATEMENT_ALREADY_PAID: "Bu ekstre zaten ödenmiş.",
	CREDIT_CARD_STATEMENT_NOT_PAID: "Bu ekstre henüz ödenmemiş.",
	CREDIT_CARD_RESERVE_CONFLICT:
		"Ekstre rezervi bu arada değişti. Sayfayı yenileyip tekrar deneyin.",
	CREDIT_CARD_STATEMENT_RECONCILIATION_NOT_BALANCED:
		"Satırların toplamı ekstre tutarına eşit değil.",
	CREDIT_CARD_STATEMENT_RECONCILIATION_CONFLICT:
		"Ekstre, harcama veya mutabakat kaydı değişmiş.",
	CREDIT_CARD_STATEMENT_RECONCILIATION_OVERALLOCATED:
		"Bu satırlar, diğer ekstrelerdekilerle birlikte harcama tutarını aşıyor veya bir kişinin payını geçiyor.",
	CREDIT_CARD_STATEMENT_RECONCILIATION_IDEMPOTENCY_CONFLICT:
		"Bu istek daha önce farklı bilgilerle gönderilmiş.",
	CREDIT_CARD_VOID_TIME_INVALID:
		"İptal şu an yapılamıyor: kaydın zamanı sunucu saatinden ileride görünüyor. Kısa süre sonra tekrar deneyin.",
	CREDIT_CARD_SPLIT_NOT_FOUND: "Ortak harcama paylaşımı bulunamadı.",
	CREDIT_CARD_SPLIT_NOT_ACTIVE: "Ortak harcama paylaşımı aktif değil.",
	CREDIT_CARD_SPLIT_REVISION_CONFLICT:
		"Paylaşım bilgileri başka bir işlemle güncellenmiş. Lütfen güncel bilgileri inceleyin.",
	CREDIT_CARD_SPLIT_IDEMPOTENCY_CONFLICT:
		"Paylaşım işlemi daha önce farklı bilgilerle gönderilmiş.",
	CREDIT_CARD_SPLIT_CONFLICT:
		"Bu ortak harcamanın bazı paylarında tahsilat kaydı bulunduğu için değişiklik bu şekilde yapılamıyor.",
	CREDIT_CARD_INSUFFICIENT_MIDAS_LIQUIDITY:
		"Midas hesabındaki serbest para yetmiyor. Bir hedefe veya rezerve ayrılmış para varsa önce onu serbest bırakın.",
	CREDIT_CARD_PAYMENT_NOT_FOUND: "Ekstre ödemesi bulunamadı.",
	CREDIT_CARD_STATEMENT_RECONCILIATION_NOT_FOUND:
		"Ekstre mutabakatı bulunamadı.",
	CREDIT_CARD_LEDGER_LINK_NOT_FOUND: WRONG_STATE,
	CREDIT_CARD_SYSTEM_ACCOUNT_NOT_FOUND: WRONG_STATE,
	EVENT_IN_FUTURE:
		"İşlem zamanı gelecekte olamaz. Tarih ve saati, gerekirse cihazınızın saatini kontrol edin.",
	MONEY_SET_ASIDE:
		"Bu para Midas hesabında bir hedefe veya rezerve ayrılmış. Önce oradan serbest bırakın, sonra tekrar deneyin.",
	PEOPLE_SETTLEMENT_BEFORE_DEBT:
		"Ödeme günü, borcun oluştuğu günden önce olamaz. İki tarihi kontrol edin.",
	TRANSACTION_INVALID_INPUT: "Kayıt bilgileri geçersiz.",
	TRANSACTION_NOT_FOUND: NOT_THERE,
	TRANSACTION_IDEMPOTENCY_CONFLICT: OTHER_REQUEST,
	TRANSACTION_REVISION_CONFLICT: CHANGED,
	TRANSACTION_ALREADY_VOIDED: "Bu kayıt zaten iptal edilmiş.",
	TRANSACTION_SOURCE_CONFLICT: WRONG_STATE,
	LEDGER_ACCOUNT_NOT_FOUND: "Hesap bulunamadı.",
	LEDGER_UNBALANCED: WRONG_STATE,
	LEDGER_IDEMPOTENCY_CONFLICT: OTHER_REQUEST,
	LEDGER_CURRENCY_MISMATCH: "Hesapların para birimi farklı.",
	LEDGER_ENTRY_NOT_FOUND: NOT_THERE,
	LEDGER_ALREADY_REVERSED: "Bu kayıt zaten geri alınmış.",
	BUDGET_CHECKPOINT_NOT_FOUND: NOT_THERE,
	BUDGET_RECOMMENDATION_NOT_FOUND: NOT_THERE,
	BUDGET_RECOMMENDATION_NOT_ACTIVE: "Bu öneri artık geçerli değil.",
	BUDGET_RECOMMENDATION_STALE:
		"Bu öneri artık geçerli değil; kayıtlar değişti.",
	PEOPLE_INVALID_STATE: WRONG_STATE,
	SHORT_TERM_GOAL_INVALID_STATE: WRONG_STATE,
	MIDAS_INVALID_STATE: WRONG_STATE,
	LONG_TERM_INVALID_STATE: WRONG_STATE,
	MONTH_CLOSE_INVALID_STATE: WRONG_STATE,
	NOTIFICATION_INVALID_STATE: WRONG_STATE,
	IMPORT_DATABASE_ERROR:
		"İçe aktarma sırasında sunucuda bir hata oluştu. Listeyi kontrol edip tekrar deneyin.",
	NOT_FOUND: NOT_THERE,
	INTERNAL_ERROR:
		"Sunucuda bir hata oluştu. Bir kayıt gönderdiyseniz yazılmış olabilir; yenisini girmeden önce listeyi kontrol edin.",
};

registerDomainErrorMessages(DOMAIN_ERROR_MESSAGES);
