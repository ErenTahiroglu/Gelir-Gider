CREATE TABLE "budget_v3_report_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"kind" varchar(10) NOT NULL,
	"report_day" date NOT NULL,
	"reason_code" varchar(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "budget_v3_report_attempt_kind_check" CHECK ("budget_v3_report_attempts"."kind" IN ('PAYMENT', 'MONTH_END'))
);
--> statement-breakpoint
CREATE TABLE "budget_v3_report_cards" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"credit_card_id" uuid NOT NULL,
	"revision_no" integer NOT NULL,
	"enabled" boolean NOT NULL,
	"idempotency_key" varchar(128) NOT NULL,
	"revision_fingerprint" varchar(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "budget_v3_report_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"credit_card_id" uuid NOT NULL,
	"statement_id" uuid NOT NULL,
	"payment_event_id" uuid NOT NULL,
	"pay_revision_id" uuid NOT NULL,
	"paid_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "budget_v3_reports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"kind" varchar(10) NOT NULL,
	"report_day" date NOT NULL,
	"policy_version" varchar(64) DEFAULT 'PERSONAL_BUDGET_V3' NOT NULL,
	"report_json" jsonb NOT NULL,
	"report_fingerprint" varchar(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "budget_v3_report_kind_check" CHECK ("budget_v3_reports"."kind" IN ('PAYMENT', 'MONTH_END'))
);
--> statement-breakpoint
ALTER TABLE "budget_v3_report_attempts" ADD CONSTRAINT "budget_v3_report_attempts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "budget_v3_report_cards" ADD CONSTRAINT "budget_v3_report_cards_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "budget_v3_report_cards" ADD CONSTRAINT "budget_v3_report_cards_credit_card_id_credit_cards_id_fk" FOREIGN KEY ("credit_card_id") REFERENCES "public"."credit_cards"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "budget_v3_report_requests" ADD CONSTRAINT "budget_v3_report_requests_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "budget_v3_report_requests" ADD CONSTRAINT "budget_v3_report_requests_credit_card_id_credit_cards_id_fk" FOREIGN KEY ("credit_card_id") REFERENCES "public"."credit_cards"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "budget_v3_report_requests" ADD CONSTRAINT "budget_v3_report_requests_statement_id_credit_card_statements_id_fk" FOREIGN KEY ("statement_id") REFERENCES "public"."credit_card_statements"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "budget_v3_report_requests" ADD CONSTRAINT "budget_v3_report_requests_payment_event_id_credit_card_statement_payment_events_id_fk" FOREIGN KEY ("payment_event_id") REFERENCES "public"."credit_card_statement_payment_events"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "budget_v3_report_requests" ADD CONSTRAINT "budget_v3_report_requests_pay_revision_id_credit_card_statement_revisions_id_fk" FOREIGN KEY ("pay_revision_id") REFERENCES "public"."credit_card_statement_revisions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "budget_v3_reports" ADD CONSTRAINT "budget_v3_reports_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "budget_v3_report_card_chain_idx" ON "budget_v3_report_cards" USING btree ("user_id","credit_card_id","revision_no");--> statement-breakpoint
CREATE UNIQUE INDEX "budget_v3_report_card_key_idx" ON "budget_v3_report_cards" USING btree ("user_id","idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "budget_v3_report_request_event_idx" ON "budget_v3_report_requests" USING btree ("payment_event_id");--> statement-breakpoint
CREATE UNIQUE INDEX "budget_v3_report_day_idx" ON "budget_v3_reports" USING btree ("user_id","kind","report_day");--> statement-breakpoint
CREATE OR REPLACE FUNCTION trg_fn_budget_v3_report_append_only()
RETURNS TRIGGER AS $$
BEGIN
	RAISE EXCEPTION 'table % is immutable: UPDATE and DELETE operations are forbidden', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER trg_budget_v3_report_cards_append_only
BEFORE UPDATE OR DELETE ON "budget_v3_report_cards"
FOR EACH ROW EXECUTE FUNCTION trg_fn_budget_v3_report_append_only();--> statement-breakpoint
CREATE TRIGGER trg_budget_v3_report_requests_append_only
BEFORE UPDATE OR DELETE ON "budget_v3_report_requests"
FOR EACH ROW EXECUTE FUNCTION trg_fn_budget_v3_report_append_only();--> statement-breakpoint
CREATE TRIGGER trg_budget_v3_reports_append_only
BEFORE UPDATE OR DELETE ON "budget_v3_reports"
FOR EACH ROW EXECUTE FUNCTION trg_fn_budget_v3_report_append_only();--> statement-breakpoint
CREATE TRIGGER trg_budget_v3_report_attempts_append_only
BEFORE UPDATE OR DELETE ON "budget_v3_report_attempts"
FOR EACH ROW EXECUTE FUNCTION trg_fn_budget_v3_report_append_only();--> statement-breakpoint
-- The day a request belongs to is decided by the database, not by the caller.
CREATE OR REPLACE FUNCTION trg_fn_budget_v3_report_request_time()
RETURNS TRIGGER AS $$
BEGIN
	NEW.created_at := clock_timestamp();
	RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER trg_budget_v3_report_requests_time
BEFORE INSERT ON "budget_v3_report_requests"
FOR EACH ROW EXECUTE FUNCTION trg_fn_budget_v3_report_request_time();
