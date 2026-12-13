CREATE TABLE "alert_setting_revisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"revision_no" integer NOT NULL,
	"statement_due_days" integer NOT NULL,
	"income_ending_days" integer NOT NULL,
	"deficit_days" integer NOT NULL,
	"support_risk_days" integer NOT NULL,
	"liquid_account_ids" jsonb NOT NULL,
	"idempotency_key" varchar(128) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "alert_setting_windows_check" CHECK ("alert_setting_revisions"."statement_due_days" BETWEEN 1 AND 30 AND "alert_setting_revisions"."income_ending_days" BETWEEN 1 AND 365 AND "alert_setting_revisions"."deficit_days" BETWEEN 1 AND 90 AND "alert_setting_revisions"."support_risk_days" BETWEEN 1 AND 31),
	CONSTRAINT "alert_setting_accounts_check" CHECK (jsonb_typeof("alert_setting_revisions"."liquid_account_ids") = 'array')
);
--> statement-breakpoint
CREATE TABLE "notification_condition_resets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"base" varchar(200) NOT NULL,
	"reset_on" date NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "alert_setting_revisions" ADD CONSTRAINT "alert_setting_revisions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_condition_resets" ADD CONSTRAINT "notification_condition_resets_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "alert_setting_chain_idx" ON "alert_setting_revisions" USING btree ("user_id","revision_no");--> statement-breakpoint
CREATE UNIQUE INDEX "alert_setting_idempotency_idx" ON "alert_setting_revisions" USING btree ("user_id","idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "notification_condition_reset_idx" ON "notification_condition_resets" USING btree ("user_id","base","reset_on");--> statement-breakpoint
CREATE OR REPLACE FUNCTION trg_fn_alert_append_only()
RETURNS TRIGGER AS $$
BEGIN
	RAISE EXCEPTION 'table % is append-only: UPDATE and DELETE operations are forbidden', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER trg_alert_setting_append_only
BEFORE UPDATE OR DELETE ON "alert_setting_revisions"
FOR EACH ROW EXECUTE FUNCTION trg_fn_alert_append_only();--> statement-breakpoint
CREATE TRIGGER trg_condition_reset_append_only
BEFORE UPDATE OR DELETE ON "notification_condition_resets"
FOR EACH ROW EXECUTE FUNCTION trg_fn_alert_append_only();--> statement-breakpoint
-- A longer statement window, and texts that say nothing on a lock screen.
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
		-- 30 is the longest window an owner can set.
		IF v_latest_rev.due_date <= NEW.scheduled_local_date
			OR v_latest_rev.due_date > NEW.scheduled_local_date + 30 THEN
			RAISE EXCEPTION 'Statement % is not due within thirty days of %', NEW.subject_id, NEW.scheduled_local_date;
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
			'title', 'Gelir-Gider uyarısı',
			'body', 'Uygulamada bakman gereken bir uyarı var.',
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
				'title', 'Gelir-Gider uyarısı',
				'body', 'Uygulamada bakman gereken bir uyarı var.',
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
