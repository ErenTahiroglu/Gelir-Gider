ALTER TABLE "notification_events" DROP CONSTRAINT "notification_events_type_check";--> statement-breakpoint
ALTER TABLE "notification_events" ADD CONSTRAINT "notification_events_type_check" CHECK ("notification_events"."notification_type" IN ('CREDIT_CARD_DUE', 'CREDIT_CARD_DUE_SOON', 'BUDGET_THRESHOLD', 'NO_SPEND_CHECK', 'INCOME_ENDING', 'PROJECTED_DEFICIT'));--> statement-breakpoint
CREATE OR REPLACE FUNCTION trg_fn_guard_notification_event_insert()
RETURNS TRIGGER AS $$
DECLARE
	v_statement RECORD;
	v_latest_rev RECORD;
	v_hour TIME;
	v_payload JSONB;
BEGIN
	-- BUDGET_THRESHOLD stays refused: it came from the rejected V2 allocations.
	IF NEW.notification_type NOT IN ('CREDIT_CARD_DUE', 'CREDIT_CARD_DUE_SOON',
		'NO_SPEND_CHECK', 'INCOME_ENDING', 'PROJECTED_DEFICIT') THEN
		RAISE EXCEPTION 'Unknown notification_type %', NEW.notification_type;
	END IF;

	-- One exact instant per type. Istanbul is UTC+03:00 all year.
	v_hour := CASE NEW.notification_type WHEN 'NO_SPEND_CHECK' THEN TIME '19:00' ELSE TIME '07:00' END;
	IF NEW.scheduled_for IS DISTINCT FROM (NEW.scheduled_local_date + v_hour) AT TIME ZONE 'UTC' THEN
		RAISE EXCEPTION 'Event scheduled_for % is not the delivery instant of % on %',
			NEW.scheduled_for, NEW.notification_type, NEW.scheduled_local_date;
	END IF;

	IF NEW.notification_type IN ('CREDIT_CARD_DUE', 'CREDIT_CARD_DUE_SOON') THEN
		SELECT * INTO v_statement FROM credit_card_statements WHERE id = NEW.subject_id;
		IF NOT FOUND OR v_statement.user_id IS DISTINCT FROM NEW.user_id THEN
			RAISE EXCEPTION '% event subject % is not a statement of the event user', NEW.notification_type, NEW.subject_id;
		END IF;
		SELECT * INTO v_latest_rev
		FROM credit_card_statement_revisions
		WHERE statement_id = NEW.subject_id
		ORDER BY revision_no DESC
		LIMIT 1;
		IF NOT FOUND OR v_latest_rev.status != 'OPEN' THEN
			RAISE EXCEPTION 'Credit card statement % latest revision is not OPEN', NEW.subject_id;
		END IF;
		IF NEW.notification_type = 'CREDIT_CARD_DUE' THEN
			IF v_latest_rev.due_date IS DISTINCT FROM NEW.scheduled_local_date THEN
				RAISE EXCEPTION 'Statement % is not due on %', NEW.subject_id, NEW.scheduled_local_date;
			END IF;
			PERFORM trg_fn_notification_validate_credit_card_due_payload(
				NEW.payload, NEW.subject_id, v_statement.credit_card_id, NEW.scheduled_local_date);
			RETURN NEW;
		END IF;
		IF v_latest_rev.due_date <= NEW.scheduled_local_date
			OR v_latest_rev.due_date > NEW.scheduled_local_date + 3 THEN
			RAISE EXCEPTION 'Statement % is not due within three days of %', NEW.subject_id, NEW.scheduled_local_date;
		END IF;
		v_payload := jsonb_build_object(
			'title', 'Kredi kartı son ödeme hatırlatması',
			'body', 'Kredi kartı ödemen yaklaşıyor.',
			'data', jsonb_build_object(
				'type', NEW.notification_type,
				'statementId', NEW.subject_id::text,
				'creditCardId', v_statement.credit_card_id::text,
				'dueDate', v_latest_rev.due_date::text,
				'deepLink', '/credit-cards/statements/' || NEW.subject_id::text));
	ELSIF NEW.notification_type = 'INCOME_ENDING' THEN
		IF NOT EXISTS (SELECT 1 FROM income_sources WHERE id = NEW.subject_id AND user_id = NEW.user_id) THEN
			RAISE EXCEPTION 'INCOME_ENDING subject % is not an income source of the event user', NEW.subject_id;
		END IF;
		IF coalesce(NEW.payload->'data'->>'endDate', '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
			RAISE EXCEPTION 'INCOME_ENDING payload has no end date';
		END IF;
		v_payload := jsonb_build_object(
			'title', 'Gelir sona eriyor',
			'body', 'Kayıtlı bir gelirin yakında sona eriyor. Uygulamada kontrol et.',
			'data', jsonb_build_object(
				'type', NEW.notification_type,
				'endDate', NEW.payload->'data'->>'endDate',
				'deepLink', '/'));
	ELSE
		IF NEW.subject_id IS DISTINCT FROM NEW.user_id THEN
			RAISE EXCEPTION '% subject must be the event user', NEW.notification_type;
		END IF;
		IF NEW.notification_type = 'PROJECTED_DEFICIT' THEN
			v_payload := jsonb_build_object(
				'title', 'Nakit açığı riski',
				'body', 'Kayıtlara göre nakit, yaklaşan ödemeleri karşılamayabilir. Uygulamada kontrol et.',
				'data', jsonb_build_object('type', NEW.notification_type, 'deepLink', '/'));
		ELSE
			v_payload := jsonb_build_object(
				'title', 'Harcama kontrolü',
				'body', 'Bugün hiç harcama yaptın mı?',
				'data', jsonb_build_object(
					'type', NEW.notification_type,
					'localDate', NEW.scheduled_local_date::text,
					'deepLink', '/'));
		END IF;
	END IF;

	-- The whole payload is fixed, so no amount can reach a push.
	IF NEW.payload IS DISTINCT FROM v_payload THEN
		RAISE EXCEPTION '% payload is not the fixed payload of the type', NEW.notification_type;
	END IF;
	RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION trg_fn_guard_notification_delivery_dispatch_insert()
RETURNS TRIGGER AS $$
DECLARE
	v_delivery RECORD;
	v_event RECORD;
	v_revision RECORD;
	v_subscription RECORD;
	v_statement_rev RECORD;
	v_last_attempt_status TEXT;
	v_latest_revision_id UUID;
	v_expected_no INT;
	v_reserved_local_date DATE;
BEGIN
	SELECT * INTO v_delivery FROM notification_deliveries WHERE id = NEW.delivery_id FOR UPDATE;
	IF NOT FOUND THEN
		RAISE EXCEPTION 'Notification delivery % not found', NEW.delivery_id;
	END IF;
	IF v_delivery.user_id IS DISTINCT FROM NEW.user_id THEN
		RAISE EXCEPTION 'Notification delivery % user_id % does not match dispatch user_id %', NEW.delivery_id, v_delivery.user_id, NEW.user_id;
	END IF;

	-- Phase 15-R2 Section A: lock the SAME push_subscriptions anchor row that
	-- trg_fn_guard_push_subscription_revision_insert locks for a
	-- REFRESH/REACTIVATE/DISABLE revision insert, so a concurrent subscription
	-- lifecycle mutation and this dispatch reservation serialize against each
	-- other rather than racing the latest-revision check below.
	SELECT * INTO v_subscription FROM push_subscriptions WHERE id = v_delivery.push_subscription_id FOR UPDATE;
	IF NOT FOUND THEN
		RAISE EXCEPTION 'Push subscription % not found for delivery %', v_delivery.push_subscription_id, NEW.delivery_id;
	END IF;
	IF v_subscription.user_id IS DISTINCT FROM NEW.user_id THEN
		RAISE EXCEPTION 'Push subscription % user_id % does not match dispatch user_id %', v_delivery.push_subscription_id, v_subscription.user_id, NEW.user_id;
	END IF;

	SELECT * INTO v_event FROM notification_events WHERE id = v_delivery.notification_event_id;
	IF NOT FOUND THEN
		RAISE EXCEPTION 'Notification event % not found for delivery %', v_delivery.notification_event_id, NEW.delivery_id;
	END IF;
	IF v_event.user_id IS DISTINCT FROM NEW.user_id THEN
		RAISE EXCEPTION 'Notification event % user_id % does not match dispatch user_id %', v_delivery.notification_event_id, v_event.user_id, NEW.user_id;
	END IF;

	-- Exact subscription-revision provenance (Section B/14/30): the bound
	-- revision must belong to this delivery's subscription, the same user,
	-- be currently ACTIVE, and be the LATEST revision for that subscription
	-- right now (i.e. it genuinely IS "the" active revision at reservation
	-- time, not a superseded one). This check now happens AFTER the
	-- push_subscriptions anchor lock above is held, closing the race window
	-- against a concurrent REFRESH/REACTIVATE/DISABLE.
	SELECT * INTO v_revision FROM push_subscription_revisions WHERE id = NEW.push_subscription_revision_id;
	IF NOT FOUND THEN
		RAISE EXCEPTION 'Push subscription revision % not found', NEW.push_subscription_revision_id;
	END IF;
	IF v_revision.subscription_id IS DISTINCT FROM v_delivery.push_subscription_id THEN
		RAISE EXCEPTION 'Push subscription revision % subscription_id % does not match delivery push_subscription_id %',
			NEW.push_subscription_revision_id, v_revision.subscription_id, v_delivery.push_subscription_id;
	END IF;
	IF v_revision.user_id IS DISTINCT FROM NEW.user_id THEN
		RAISE EXCEPTION 'Push subscription revision % user_id % does not match dispatch user_id %', NEW.push_subscription_revision_id, v_revision.user_id, NEW.user_id;
	END IF;
	IF v_revision.status != 'ACTIVE' THEN
		RAISE EXCEPTION 'Push subscription revision % status % is not ACTIVE; cannot reserve a dispatch against it', NEW.push_subscription_revision_id, v_revision.status;
	END IF;

	SELECT id INTO v_latest_revision_id
	FROM push_subscription_revisions
	WHERE subscription_id = v_delivery.push_subscription_id
	ORDER BY revision_no DESC
	LIMIT 1;
	IF v_latest_revision_id IS DISTINCT FROM NEW.push_subscription_revision_id THEN
		RAISE EXCEPTION 'Push subscription revision % is not the current latest revision % of subscription % (a newer revision exists; reservation must bind to the exact revision in use)',
			NEW.push_subscription_revision_id, v_latest_revision_id, v_delivery.push_subscription_id;
	END IF;

	-- Unbranched dispatch_no chain (mirrors the attempt chain, Section A).
	SELECT COALESCE(MAX(dispatch_no), 0) + 1 INTO v_expected_no
	FROM notification_delivery_dispatches
	WHERE delivery_id = NEW.delivery_id;
	IF NEW.dispatch_no != v_expected_no THEN
		RAISE EXCEPTION 'Notification delivery % dispatch_no % does not match expected next dispatch_no % (unbranched sequence required)',
			NEW.delivery_id, NEW.dispatch_no, v_expected_no;
	END IF;

	-- A statement alert needs a statement that is still OPEN. Other types have
	-- no statement; the application checks their condition before reserving.
	IF v_event.notification_type IN ('CREDIT_CARD_DUE', 'CREDIT_CARD_DUE_SOON') THEN
		SELECT * INTO v_statement_rev
		FROM credit_card_statement_revisions
		WHERE statement_id = v_event.subject_id
		ORDER BY revision_no DESC
		LIMIT 1;
		IF NOT FOUND THEN
			RAISE EXCEPTION 'Credit card statement % has no revisions (dispatch reservation)', v_event.subject_id;
		END IF;
		IF v_statement_rev.status != 'OPEN' THEN
			RAISE EXCEPTION 'Credit card statement % latest status % is not OPEN; cannot reserve a new dispatch', v_event.subject_id, v_statement_rev.status;
		END IF;
	END IF;

	-- Phase 15-R2 Section F: no dispatch after a terminal delivery state --
	-- only a RETRYABLE_FAILURE latest attempt (or no attempt at all yet) may
	-- be followed by a new dispatch reservation.
	SELECT status INTO v_last_attempt_status
	FROM notification_delivery_attempts
	WHERE delivery_id = NEW.delivery_id
	ORDER BY attempt_no DESC
	LIMIT 1;
	IF FOUND THEN
		IF v_last_attempt_status != 'RETRYABLE_FAILURE' THEN
			RAISE EXCEPTION 'Notification delivery % latest attempt status % does not permit a new dispatch reservation (only RETRYABLE_FAILURE may be retried)', NEW.delivery_id, v_last_attempt_status;
		END IF;
	END IF;

	-- Phase 15-R2 Section F: no second unresolved dispatch -- there must be
	-- no existing dispatch reservation for this delivery lacking a bound
	-- attempt result before a new one may be reserved.
	IF EXISTS (
		SELECT 1 FROM notification_delivery_dispatches d
		WHERE d.delivery_id = NEW.delivery_id
		AND NOT EXISTS (SELECT 1 FROM notification_delivery_attempts a WHERE a.dispatch_id = d.id)
	) THEN
		RAISE EXCEPTION 'Notification delivery % already has an unresolved dispatch reservation; cannot reserve a second one concurrently', NEW.delivery_id;
	END IF;

	-- >=12:00-and-same-day dispatch-time authority (Section E/20): a
	-- dispatch may only be reserved at or after the event's scheduled_for
	-- instant, and on the exact same Europe/Istanbul calendar date as the
	-- event's scheduled_local_date. Fixed +03:00 arithmetic (no tzdata
	-- dependency), mirroring migration 0045's local-date -> UTC direction.
	IF NEW.reserved_at < v_event.scheduled_for THEN
		RAISE EXCEPTION 'Dispatch reserved_at % is before event scheduled_for % for delivery %', NEW.reserved_at, v_event.scheduled_for, NEW.delivery_id;
	END IF;
	v_reserved_local_date := ((NEW.reserved_at AT TIME ZONE 'UTC') + INTERVAL '3 hours')::date;
	IF v_reserved_local_date IS DISTINCT FROM v_event.scheduled_local_date THEN
		RAISE EXCEPTION 'Dispatch reserved_at % Europe/Istanbul local date % does not match event scheduled_local_date % for delivery %',
			NEW.reserved_at, v_reserved_local_date, v_event.scheduled_local_date, NEW.delivery_id;
	END IF;

	-- Phase 15-R2 Section E: scheduler_hour_slot must be EXACTLY the UTC-hour
	-- truncation of reserved_at, independent of DB session timezone. Mirrors
	-- truncateToSchedulerHourSlot in src/notifications/delivery.ts
	-- (ms - (ms % 3_600_000)), which is exactly UTC-hour flooring.
	IF NEW.scheduler_hour_slot IS DISTINCT FROM (date_trunc('hour', NEW.reserved_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') THEN
		RAISE EXCEPTION 'Dispatch scheduler_hour_slot % does not correspond to the UTC-hour truncation of reserved_at % (expected %)',
			NEW.scheduler_hour_slot, NEW.reserved_at, (date_trunc('hour', NEW.reserved_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC');
	END IF;

	RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION trg_fn_guard_notification_delivery_attempt_insert()
RETURNS TRIGGER AS $$
DECLARE
	v_delivery RECORD;
	v_event RECORD;
	v_dispatch RECORD;
	v_statement_rev RECORD;
	v_expected_no INT;
	v_last_status TEXT;
	v_attempted_local_date DATE;
BEGIN
	SELECT * INTO v_delivery FROM notification_deliveries WHERE id = NEW.delivery_id FOR UPDATE;
	IF NOT FOUND THEN
		RAISE EXCEPTION 'Notification delivery % not found', NEW.delivery_id;
	END IF;
	IF v_delivery.user_id IS DISTINCT FROM NEW.user_id THEN
		RAISE EXCEPTION 'Notification delivery % user_id % does not match attempt user_id %', NEW.delivery_id, v_delivery.user_id, NEW.user_id;
	END IF;

	SELECT * INTO v_event FROM notification_events WHERE id = v_delivery.notification_event_id;
	IF NOT FOUND THEN
		RAISE EXCEPTION 'Notification event % not found for delivery %', v_delivery.notification_event_id, NEW.delivery_id;
	END IF;

	SELECT COALESCE(MAX(attempt_no), 0) + 1 INTO v_expected_no
	FROM notification_delivery_attempts
	WHERE delivery_id = NEW.delivery_id;

	IF NEW.attempt_no != v_expected_no THEN
		RAISE EXCEPTION 'Notification delivery % attempt_no % does not match expected next attempt_no % (unbranched sequence required)',
			NEW.delivery_id, NEW.attempt_no, v_expected_no;
	END IF;

	IF NEW.attempt_no > 1 THEN
		SELECT status INTO v_last_status
		FROM notification_delivery_attempts
		WHERE delivery_id = NEW.delivery_id AND attempt_no = NEW.attempt_no - 1;

		IF v_last_status != 'RETRYABLE_FAILURE' THEN
			RAISE EXCEPTION 'Notification delivery % preceding attempt status % does not permit a next attempt (only RETRYABLE_FAILURE may be retried)',
				NEW.delivery_id, v_last_status;
		END IF;
	END IF;

	-- Dispatch reservation binding (Phase 15-R1 Section A/J/31): every
	-- network-attempted outcome must bind to exactly one dispatch
	-- reservation belonging to the SAME delivery, and that reservation must
	-- not already have a bound result. SUPPRESSED_OBSOLETE is the only
	-- status permitted to skip the network entirely (no dispatch needed) --
	-- and, as of Phase 15-R2 Section F, it may only be recorded once the
	-- underlying statement is confirmed NOT OPEN, so a suppression can never
	-- be used to silently swallow a delivery that is still actually due.
	IF NEW.status = 'SUPPRESSED_OBSOLETE' THEN
		IF NEW.dispatch_id IS NOT NULL THEN
			RAISE EXCEPTION 'SUPPRESSED_OBSOLETE notification delivery attempts must not bind a dispatch reservation (no network call was ever attempted)';
		END IF;
		-- A statement alert is obsolete only when the statement is no longer
		-- OPEN or its due date moved.
		IF v_event.notification_type IN ('CREDIT_CARD_DUE', 'CREDIT_CARD_DUE_SOON') THEN
			SELECT * INTO v_statement_rev
			FROM credit_card_statement_revisions
			WHERE statement_id = v_event.subject_id
			ORDER BY revision_no DESC
			LIMIT 1;
			IF NOT FOUND THEN
				RAISE EXCEPTION 'Credit card statement % has no revisions (suppression check)', v_event.subject_id;
			END IF;
			IF v_statement_rev.status = 'OPEN'
				AND v_statement_rev.due_date::text = v_event.payload->'data'->>'dueDate' THEN
				RAISE EXCEPTION 'Cannot record SUPPRESSED_OBSOLETE while credit card statement % is still OPEN', v_event.subject_id;
			END IF;
		END IF;
	ELSE
		IF NEW.dispatch_id IS NULL THEN
			RAISE EXCEPTION 'Notification delivery attempt with status % must bind the exact dispatch reservation whose network call it resolves', NEW.status;
		END IF;
		SELECT * INTO v_dispatch FROM notification_delivery_dispatches WHERE id = NEW.dispatch_id;
		IF NOT FOUND THEN
			RAISE EXCEPTION 'Notification delivery dispatch reservation % not found', NEW.dispatch_id;
		END IF;
		IF v_dispatch.delivery_id IS DISTINCT FROM NEW.delivery_id THEN
			RAISE EXCEPTION 'Dispatch reservation % belongs to delivery %, not attempt delivery % (cross-delivery binding forbidden)',
				NEW.dispatch_id, v_dispatch.delivery_id, NEW.delivery_id;
		END IF;
		IF EXISTS (SELECT 1 FROM notification_delivery_attempts WHERE dispatch_id = NEW.dispatch_id) THEN
			RAISE EXCEPTION 'Dispatch reservation % already has a bound attempt result (exactly one result per reservation)', NEW.dispatch_id;
		END IF;
	END IF;

	-- >=12:00-and-same-day time authority re-applied to attempted_at
	-- (Section E/20 defense-in-depth: attempts carry an independent
	-- attempted_at distinct from the dispatch's reserved_at).
	IF NEW.attempted_at < v_event.scheduled_for THEN
		RAISE EXCEPTION 'Attempt attempted_at % is before event scheduled_for % for delivery %', NEW.attempted_at, v_event.scheduled_for, NEW.delivery_id;
	END IF;
	v_attempted_local_date := ((NEW.attempted_at AT TIME ZONE 'UTC') + INTERVAL '3 hours')::date;
	IF v_attempted_local_date IS DISTINCT FROM v_event.scheduled_local_date THEN
		RAISE EXCEPTION 'Attempt attempted_at % Europe/Istanbul local date % does not match event scheduled_local_date % for delivery %',
			NEW.attempted_at, v_attempted_local_date, v_event.scheduled_local_date, NEW.delivery_id;
	END IF;

	RETURN NEW;
END;
$$ LANGUAGE plpgsql;
