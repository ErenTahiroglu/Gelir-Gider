CREATE TABLE "budget_v3_plan_revisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"period_month" date NOT NULL,
	"revision_no" integer NOT NULL,
	"operation" varchar(10) NOT NULL,
	"policy_version" varchar(64) DEFAULT 'PERSONAL_BUDGET_V3' NOT NULL,
	"currency" varchar(3) DEFAULT 'TRY' NOT NULL,
	"mandatory_ceiling" numeric(18, 2) NOT NULL,
	"discretionary_ceiling" numeric(18, 2) NOT NULL,
	"idempotency_key" varchar(128) NOT NULL,
	"revision_fingerprint" varchar(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "budget_v3_plan_month_check" CHECK (EXTRACT(DAY FROM "budget_v3_plan_revisions"."period_month") = 1),
	CONSTRAINT "budget_v3_plan_operation_check" CHECK ("budget_v3_plan_revisions"."operation" IN ('CREATE', 'UPDATE', 'VOID')),
	CONSTRAINT "budget_v3_plan_policy_check" CHECK ("budget_v3_plan_revisions"."policy_version" = 'PERSONAL_BUDGET_V3'),
	CONSTRAINT "budget_v3_plan_currency_check" CHECK ("budget_v3_plan_revisions"."currency" = 'TRY'),
	CONSTRAINT "budget_v3_plan_ceiling_check" CHECK ("budget_v3_plan_revisions"."mandatory_ceiling" >= 0 AND "budget_v3_plan_revisions"."discretionary_ceiling" >= 0)
);
--> statement-breakpoint
ALTER TABLE "budget_v3_plan_revisions" ADD CONSTRAINT "budget_v3_plan_revisions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "budget_v3_plan_chain_idx" ON "budget_v3_plan_revisions" USING btree ("user_id","period_month","revision_no");--> statement-breakpoint
CREATE UNIQUE INDEX "budget_v3_plan_idempotency_idx" ON "budget_v3_plan_revisions" USING btree ("user_id","idempotency_key");--> statement-breakpoint
CREATE OR REPLACE FUNCTION trg_fn_budget_v3_plan_append_only()
RETURNS TRIGGER AS $$
BEGIN
	RAISE EXCEPTION 'table % is immutable: UPDATE and DELETE operations are forbidden', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER trg_budget_v3_plan_append_only
BEFORE UPDATE OR DELETE ON "budget_v3_plan_revisions"
FOR EACH ROW EXECUTE FUNCTION trg_fn_budget_v3_plan_append_only();--> statement-breakpoint
-- One chain per user and month. CREATE starts it and follows a VOID; UPDATE
-- and VOID need a live plan. The time of a revision is the database's own, later
-- than the one before it, and never in a month after the planned one.
CREATE OR REPLACE FUNCTION trg_fn_budget_v3_plan_chain()
RETURNS TRIGGER AS $$
DECLARE
	v_previous "budget_v3_plan_revisions"%ROWTYPE;
BEGIN
	PERFORM pg_advisory_xact_lock(hashtextextended('month-plan:' || NEW.user_id::text, 0));
	SELECT * INTO v_previous FROM "budget_v3_plan_revisions"
	 WHERE user_id = NEW.user_id AND period_month = NEW.period_month
	 ORDER BY revision_no DESC LIMIT 1;
	IF NOT FOUND THEN
		IF NEW.revision_no <> 1 OR NEW.operation <> 'CREATE' THEN
			RAISE EXCEPTION 'month plan chain must start with CREATE revision 1';
		END IF;
		NEW.created_at := clock_timestamp();
	ELSE
		IF NEW.revision_no <> v_previous.revision_no + 1
			OR (NEW.operation = 'CREATE') <> (v_previous.operation = 'VOID') THEN
			RAISE EXCEPTION 'invalid month plan revision % % after %', NEW.operation, NEW.revision_no, v_previous.revision_no;
		END IF;
		NEW.created_at := GREATEST(clock_timestamp(), v_previous.created_at + interval '1 millisecond');
	END IF;
	IF NEW.period_month < date_trunc('month', NEW.created_at AT TIME ZONE 'Europe/Istanbul')::date THEN
		RAISE EXCEPTION 'a past month cannot be planned';
	END IF;
	RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER trg_budget_v3_plan_chain
BEFORE INSERT ON "budget_v3_plan_revisions"
FOR EACH ROW EXECUTE FUNCTION trg_fn_budget_v3_plan_chain();
