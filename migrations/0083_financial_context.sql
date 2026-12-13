CREATE TABLE "financial_context_revisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"context_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"revision_no" integer NOT NULL,
	"operation" varchar(10) NOT NULL,
	"dimension" varchar(20) NOT NULL,
	"income_source_id" uuid,
	"state" varchar(10) NOT NULL,
	"certainty" varchar(10) NOT NULL,
	"effective_date" date NOT NULL,
	"until_date" date,
	"amount" numeric(18, 2),
	"note" varchar(500),
	"idempotency_key" varchar(128) NOT NULL,
	"revision_fingerprint" varchar(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "financial_context_operation_check" CHECK ("financial_context_revisions"."operation" IN ('CREATE', 'UPDATE', 'VOID')),
	CONSTRAINT "financial_context_dimension_check" CHECK ("financial_context_revisions"."dimension" IN ('INCOME_END', 'SUPPORT_CEILING', 'TRANSITION', 'EDUCATION', 'EMPLOYMENT', 'HOUSING')),
	CONSTRAINT "financial_context_state_check" CHECK ("financial_context_revisions"."state" IN ('PLANNED', 'ACTIVE', 'ENDED', 'UNCERTAIN')),
	CONSTRAINT "financial_context_certainty_check" CHECK ("financial_context_revisions"."certainty" IN ('CONFIRMED', 'FORECAST')),
	CONSTRAINT "financial_context_source_check" CHECK (("financial_context_revisions"."dimension" = 'INCOME_END') = ("financial_context_revisions"."income_source_id" IS NOT NULL)),
	CONSTRAINT "financial_context_amount_check" CHECK (("financial_context_revisions"."dimension" = 'SUPPORT_CEILING') = ("financial_context_revisions"."amount" IS NOT NULL) AND ("financial_context_revisions"."amount" IS NULL OR "financial_context_revisions"."amount" > 0)),
	CONSTRAINT "financial_context_range_check" CHECK ("financial_context_revisions"."until_date" IS NULL OR ("financial_context_revisions"."dimension" <> 'INCOME_END' AND "financial_context_revisions"."until_date" >= "financial_context_revisions"."effective_date")),
	CONSTRAINT "financial_context_note_check" CHECK ("financial_context_revisions"."dimension" IN ('INCOME_END', 'SUPPORT_CEILING') OR "financial_context_revisions"."note" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "financial_context_revisions" ADD CONSTRAINT "financial_context_revisions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "financial_context_revisions" ADD CONSTRAINT "financial_context_revisions_income_source_id_income_sources_id_fk" FOREIGN KEY ("income_source_id") REFERENCES "public"."income_sources"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "financial_context_chain_idx" ON "financial_context_revisions" USING btree ("context_id","revision_no");--> statement-breakpoint
CREATE UNIQUE INDEX "financial_context_idempotency_idx" ON "financial_context_revisions" USING btree ("user_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "financial_context_user_dimension_idx" ON "financial_context_revisions" USING btree ("user_id","dimension");--> statement-breakpoint
CREATE OR REPLACE FUNCTION trg_fn_financial_context_append_only()
RETURNS TRIGGER AS $$
BEGIN
	RAISE EXCEPTION 'table % is immutable: UPDATE and DELETE operations are forbidden', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER trg_financial_context_append_only
BEFORE UPDATE OR DELETE ON "financial_context_revisions"
FOR EACH ROW EXECUTE FUNCTION trg_fn_financial_context_append_only();--> statement-breakpoint
-- A chain starts with CREATE at 1, grows one revision at a time, keeps its
-- owner and subject and ends at VOID. An income must belong to the same user.
CREATE OR REPLACE FUNCTION trg_fn_financial_context_chain()
RETURNS TRIGGER AS $$
DECLARE
	v_previous "financial_context_revisions"%ROWTYPE;
BEGIN
	SELECT * INTO v_previous FROM "financial_context_revisions"
	 WHERE context_id = NEW.context_id
	 ORDER BY revision_no DESC LIMIT 1;
	IF NOT FOUND THEN
		IF NEW.revision_no <> 1 OR NEW.operation <> 'CREATE' THEN
			RAISE EXCEPTION 'financial context chain must start with CREATE revision 1';
		END IF;
	ELSIF NEW.operation = 'CREATE'
		OR v_previous.operation = 'VOID'
		OR NEW.revision_no <> v_previous.revision_no + 1
		OR NEW.user_id <> v_previous.user_id
		OR NEW.dimension <> v_previous.dimension
		OR NEW.income_source_id IS DISTINCT FROM v_previous.income_source_id THEN
		RAISE EXCEPTION 'invalid financial context revision % after %', NEW.revision_no, v_previous.revision_no;
	END IF;
	IF NEW.income_source_id IS NOT NULL AND NOT EXISTS (
		SELECT 1 FROM "income_sources"
		 WHERE id = NEW.income_source_id AND user_id = NEW.user_id
	) THEN
		RAISE EXCEPTION 'financial context income does not belong to the user';
	END IF;
	RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER trg_financial_context_chain
BEFORE INSERT ON "financial_context_revisions"
FOR EACH ROW EXECUTE FUNCTION trg_fn_financial_context_chain();
