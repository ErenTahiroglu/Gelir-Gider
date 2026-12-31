/** What the card screens show for a refused or unanswered request. */
import "./domain-errors";
import { ApiError, mapErrorCodeToUserMessage } from "./errors";

export function mapCreditCardError(err: unknown): string {
	const { code, message } = (err && typeof err === "object" ? err : {}) as {
		code?: unknown;
		message?: unknown;
	};
	if (code === "NETWORK_ERROR") {
		return "İşlemin tamamlanıp tamamlanmadığı doğrulanamadı.";
	}
	if (err instanceof ApiError) return err.userMessage;
	if (typeof code === "string") return mapErrorCodeToUserMessage(code);
	return typeof message === "string" && message
		? message
		: "Beklenmeyen bir hata oluştu.";
}
