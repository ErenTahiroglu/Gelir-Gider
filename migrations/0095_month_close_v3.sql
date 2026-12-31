CREATE TABLE "budget_v3_month_closes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"period_month" date NOT NULL,
	"revision_no" integer NOT NULL,
	"known_until" timestamp with time zone NOT NULL,
	"records_confirmed" boolean NOT NULL,
	"family_records_confirmed" boolean NOT NULL,
	"policy_version" varchar(64) DEFAULT 'PERSONAL_BUDGET_V3' NOT NULL,
	"close_json" jsonb NOT NULL,
	"close_fingerprint" varchar(64) NOT NULL,
	"idempotency_key" varchar(128) NOT NULL,
	"request_fingerprint" varchar(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "budget_v3_month_close_month_check" CHECK (EXTRACT(DAY FROM "budget_v3_month_closes"."period_month") = 1),
	CONSTRAINT "budget_v3_month_close_policy_check" CHECK ("budget_v3_month_closes"."policy_version" = 'PERSONAL_BUDGET_V3')
);
--> statement-breakpoint
ALTER TABLE "budget_v3_month_closes" ADD CONSTRAINT "budget_v3_month_closes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "budget_v3_month_close_chain_idx" ON "budget_v3_month_closes" USING btree ("user_id","period_month","revision_no");--> statement-breakpoint
CREATE UNIQUE INDEX "budget_v3_month_close_key_idx" ON "budget_v3_month_closes" USING btree ("user_id","idempotency_key");--> statement-breakpoint
-- One chain per month, only for a month that ended, and the cutoff is the
-- time of the close by the clock of the database.
CREATE OR REPLACE FUNCTION trg_fn_budget_v3_month_close_chain()
RETURNS TRIGGER AS $$
DECLARE
	v_last integer;
	v_known timestamp with time zone;
BEGIN
	PERFORM pg_advisory_xact_lock(hashtextextended('month-close-v3:' || NEW.user_id::text, 0));
	NEW.created_at := clock_timestamp();
	IF NEW.known_until > NEW.created_at + interval '1 second'
		OR NEW.known_until < NEW.created_at - interval '5 minutes' THEN
		RAISE EXCEPTION 'budget_v3_month_closes: the cutoff is the time of the close';
	END IF;
	IF (NEW.period_month + interval '1 month') AT TIME ZONE 'Europe/Istanbul' > NEW.known_until THEN
		RAISE EXCEPTION 'budget_v3_month_closes: the month has not ended';
	END IF;
	SELECT revision_no, known_until INTO v_last, v_known FROM budget_v3_month_closes
	 WHERE user_id = NEW.user_id AND period_month = NEW.period_month
	 ORDER BY revision_no DESC LIMIT 1;
	IF NEW.revision_no <> COALESCE(v_last, 0) + 1 OR NEW.known_until < v_known THEN
		RAISE EXCEPTION 'budget_v3_month_closes: a close must follow the latest close of its month';
	END IF;
	RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER trg_budget_v3_month_closes_chain
BEFORE INSERT ON "budget_v3_month_closes"
FOR EACH ROW EXECUTE FUNCTION trg_fn_budget_v3_month_close_chain();--> statement-breakpoint
CREATE TRIGGER trg_budget_v3_month_closes_append_only
BEFORE UPDATE OR DELETE ON "budget_v3_month_closes"
FOR EACH ROW EXECUTE FUNCTION trg_fn_budget_v3_report_append_only();
