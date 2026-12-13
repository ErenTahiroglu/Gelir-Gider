import { formatIstanbulPurchaseDate } from "./calendar";
import { CreditCardError } from "./errors";

/**
 * Trusted server clock for credit-card lifecycle chronology rules (INT-01).
 *
 * Production code always reads `new Date()` on the Worker. Tests may install a
 * fixed clock so chronology cases never depend on the calendar date. The
 * override is process-local and must be cleared in a `finally` block.
 */
let clockOverride: (() => Date) | null = null;

export function getServerNow(): Date {
	return clockOverride ? clockOverride() : new Date();
}

export function setServerClockForTest(fn: (() => Date) | null): void {
	clockOverride = fn;
}

/**
 * DEC-10: a CREATE or UPDATE records something that has happened, so its time
 * cannot be later than the trusted server clock (no tolerance). Call it on the
 * fresh path only: an idempotent replay returns the stored result.
 */
export function assertNotFutureEvent(
	occurredAt: Date,
	{ calendarDate = false } = {},
): void {
	const now = getServerNow();
	// A date without a time has happened once its Istanbul day has begun.
	const future = calendarDate
		? formatIstanbulPurchaseDate(occurredAt) > formatIstanbulPurchaseDate(now)
		: occurredAt.getTime() > now.getTime();
	if (future) {
		throw new CreditCardError(
			"CREDIT_CARD_FUTURE_DATE",
			"The event time is in the future",
		);
	}
}

/**
 * INT-01: chronology rule for a NEW purchase/split VOID. Equal to the
 * predecessor is allowed; earlier is not. A time later than the trusted server
 * clock is not allowed (no tolerance). Delayed recording with a valid
 * historical time stays allowed.
 */
export function assertVoidChronology(params: {
	occurredAt: Date;
	predecessorOccurredAt: Date;
	serverNow: Date;
}): void {
	if (params.occurredAt.getTime() < params.predecessorOccurredAt.getTime()) {
		throw new CreditCardError(
			"CREDIT_CARD_VOID_TIME_INVALID",
			"Cancellation time is earlier than the record it cancels",
		);
	}
	if (params.occurredAt.getTime() > params.serverNow.getTime()) {
		throw new CreditCardError(
			"CREDIT_CARD_VOID_TIME_INVALID",
			"Cancellation time is in the future",
		);
	}
}
