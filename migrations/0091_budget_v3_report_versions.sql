CREATE TABLE "budget_v3_report_checks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"check_day" date NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DROP INDEX "budget_v3_report_day_idx";--> statement-breakpoint
ALTER TABLE "budget_v3_reports" ADD COLUMN "revision_no" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "budget_v3_reports" ADD COLUMN "known_until" timestamp with time zone;--> statement-breakpoint
-- A report written before this column used the records of its own moment. Only
-- the new column is filled; what the report says stays as it was sealed.
ALTER TABLE "budget_v3_reports" DISABLE TRIGGER trg_budget_v3_reports_append_only;--> statement-breakpoint
UPDATE "budget_v3_reports" SET "known_until" = "created_at";--> statement-breakpoint
ALTER TABLE "budget_v3_reports" ENABLE TRIGGER trg_budget_v3_reports_append_only;--> statement-breakpoint
ALTER TABLE "budget_v3_reports" ALTER COLUMN "known_until" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "budget_v3_reports" ADD COLUMN "supersedes_report_id" uuid;--> statement-breakpoint
ALTER TABLE "budget_v3_reports" ADD COLUMN "supersede_reason" varchar(32);--> statement-breakpoint
ALTER TABLE "budget_v3_report_checks" ADD CONSTRAINT "budget_v3_report_checks_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "budget_v3_report_check_day_idx" ON "budget_v3_report_checks" USING btree ("user_id","check_day");--> statement-breakpoint
ALTER TABLE "budget_v3_reports" ADD CONSTRAINT "budget_v3_reports_supersedes_report_id_budget_v3_reports_id_fk" FOREIGN KEY ("supersedes_report_id") REFERENCES "public"."budget_v3_reports"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "budget_v3_report_day_idx" ON "budget_v3_reports" USING btree ("user_id","kind","report_day","revision_no");--> statement-breakpoint
ALTER TABLE "budget_v3_reports" ADD CONSTRAINT "budget_v3_report_supersede_check" CHECK (("budget_v3_reports"."revision_no" = 1 AND "budget_v3_reports"."supersedes_report_id" IS NULL AND "budget_v3_reports"."supersede_reason" IS NULL)
				OR ("budget_v3_reports"."revision_no" > 1 AND "budget_v3_reports"."supersedes_report_id" IS NOT NULL AND "budget_v3_reports"."supersede_reason" IN ('RECORDS_CHANGED', 'STORED_REPORT_DAMAGED') AND "budget_v3_reports"."supersede_reason" IS NOT NULL));--> statement-breakpoint
-- A new version follows the latest one of the same report and knows more.
CREATE OR REPLACE FUNCTION trg_fn_budget_v3_report_chain()
RETURNS TRIGGER AS $$
BEGIN
	IF NEW.revision_no > 1 AND NOT EXISTS (
		SELECT 1 FROM budget_v3_reports p
		WHERE p.id = NEW.supersedes_report_id
			AND p.user_id = NEW.user_id
			AND p.kind = NEW.kind
			AND p.report_day = NEW.report_day
			AND p.revision_no = NEW.revision_no - 1
			AND p.known_until < NEW.known_until
	) THEN
		RAISE EXCEPTION 'budget_v3_reports: a version must follow the latest version of its report';
	END IF;
	RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER trg_budget_v3_reports_chain
BEFORE INSERT ON "budget_v3_reports"
FOR EACH ROW EXECUTE FUNCTION trg_fn_budget_v3_report_chain();--> statement-breakpoint
CREATE TRIGGER trg_budget_v3_report_checks_append_only
BEFORE UPDATE OR DELETE ON "budget_v3_report_checks"
FOR EACH ROW EXECUTE FUNCTION trg_fn_budget_v3_report_append_only();
