CREATE TABLE "family_funded_consumption_revisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"consumption_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"revision_no" integer NOT NULL,
	"operation" varchar(10) NOT NULL,
	"purchase_date" date NOT NULL,
	"amount" numeric(18, 2) NOT NULL,
	"currency" varchar(3) DEFAULT 'TRY' NOT NULL,
	"spending_category_id" uuid NOT NULL,
	"budget_category" varchar(30) NOT NULL,
	"description" varchar(500),
	"beneficiary" varchar(10) NOT NULL,
	"funding_source" varchar(20) DEFAULT 'FAMILY_DIRECT' NOT NULL,
	"instrument_label" varchar(100),
	"idempotency_key" varchar(128) NOT NULL,
	"revision_fingerprint" varchar(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "family_consumption_amount_check" CHECK ("family_funded_consumption_revisions"."amount" > 0),
	CONSTRAINT "family_consumption_currency_check" CHECK ("family_funded_consumption_revisions"."currency" = 'TRY'),
	CONSTRAINT "family_consumption_operation_check" CHECK ("family_funded_consumption_revisions"."operation" IN ('CREATE', 'UPDATE', 'VOID')),
	CONSTRAINT "family_consumption_budget_category_check" CHECK ("family_funded_consumption_revisions"."budget_category" IN ('MANDATORY_EXPENSE', 'DISCRETIONARY_SPEND')),
	CONSTRAINT "family_consumption_beneficiary_check" CHECK ("family_funded_consumption_revisions"."beneficiary" IN ('SELF', 'OTHER')),
	CONSTRAINT "family_consumption_funding_check" CHECK ("family_funded_consumption_revisions"."funding_source" = 'FAMILY_DIRECT')
);
--> statement-breakpoint
ALTER TABLE "family_funded_consumption_revisions" ADD CONSTRAINT "family_funded_consumption_revisions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "family_funded_consumption_revisions" ADD CONSTRAINT "family_funded_consumption_revisions_spending_category_id_spending_categories_id_fk" FOREIGN KEY ("spending_category_id") REFERENCES "public"."spending_categories"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "family_consumption_chain_idx" ON "family_funded_consumption_revisions" USING btree ("consumption_id","revision_no");--> statement-breakpoint
CREATE UNIQUE INDEX "family_consumption_idempotency_idx" ON "family_funded_consumption_revisions" USING btree ("user_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "family_consumption_user_date_idx" ON "family_funded_consumption_revisions" USING btree ("user_id","purchase_date");--> statement-breakpoint
CREATE OR REPLACE FUNCTION trg_fn_family_consumption_append_only()
RETURNS TRIGGER AS $$
BEGIN
	RAISE EXCEPTION 'table % is immutable: UPDATE and DELETE operations are forbidden', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER trg_family_consumption_append_only
BEFORE UPDATE OR DELETE ON "family_funded_consumption_revisions"
FOR EACH ROW EXECUTE FUNCTION trg_fn_family_consumption_append_only();--> statement-breakpoint
-- A chain starts with CREATE at 1, grows one revision at a time, keeps its
-- owner and ends at VOID. A category must belong to the same user.
CREATE OR REPLACE FUNCTION trg_fn_family_consumption_chain()
RETURNS TRIGGER AS $$
DECLARE
	v_previous "family_funded_consumption_revisions"%ROWTYPE;
BEGIN
	SELECT * INTO v_previous FROM "family_funded_consumption_revisions"
	 WHERE consumption_id = NEW.consumption_id
	 ORDER BY revision_no DESC LIMIT 1;
	IF NOT FOUND THEN
		IF NEW.revision_no <> 1 OR NEW.operation <> 'CREATE' THEN
			RAISE EXCEPTION 'family consumption chain must start with CREATE revision 1';
		END IF;
	ELSIF NEW.operation = 'CREATE'
		OR v_previous.operation = 'VOID'
		OR NEW.revision_no <> v_previous.revision_no + 1
		OR NEW.user_id <> v_previous.user_id THEN
		RAISE EXCEPTION 'invalid family consumption revision % after %', NEW.revision_no, v_previous.revision_no;
	END IF;
	IF NOT EXISTS (
		SELECT 1 FROM "spending_categories"
		 WHERE id = NEW.spending_category_id AND user_id = NEW.user_id
	) THEN
		RAISE EXCEPTION 'family consumption category does not belong to the user';
	END IF;
	RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER trg_family_consumption_chain
BEFORE INSERT ON "family_funded_consumption_revisions"
FOR EACH ROW EXECUTE FUNCTION trg_fn_family_consumption_chain();
