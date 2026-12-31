ALTER TABLE "financial_context_revisions" DROP CONSTRAINT "financial_context_dimension_check";--> statement-breakpoint
ALTER TABLE "financial_context_revisions" DROP CONSTRAINT "financial_context_amount_check";--> statement-breakpoint
ALTER TABLE "financial_context_revisions" DROP CONSTRAINT "financial_context_note_check";--> statement-breakpoint
ALTER TABLE "financial_context_revisions" ADD COLUMN "midas_bucket_id" uuid;--> statement-breakpoint
ALTER TABLE "financial_context_revisions" ADD COLUMN "currency_code" varchar(3);--> statement-breakpoint
ALTER TABLE "financial_context_revisions" ADD CONSTRAINT "financial_context_revisions_midas_bucket_id_midas_buckets_id_fk" FOREIGN KEY ("midas_bucket_id") REFERENCES "public"."midas_buckets"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "financial_context_revisions" ADD CONSTRAINT "financial_context_currency_check" CHECK (("financial_context_revisions"."dimension" = 'CURRENCY') = ("financial_context_revisions"."currency_code" IS NOT NULL) AND ("financial_context_revisions"."currency_code" IS NULL OR "financial_context_revisions"."currency_code" ~ '^[A-Z]{3}$'));--> statement-breakpoint
ALTER TABLE "financial_context_revisions" ADD CONSTRAINT "financial_context_bucket_check" CHECK ("financial_context_revisions"."midas_bucket_id" IS NULL OR "financial_context_revisions"."dimension" = 'RESERVE');--> statement-breakpoint
ALTER TABLE "financial_context_revisions" ADD CONSTRAINT "financial_context_dimension_check" CHECK ("financial_context_revisions"."dimension" IN ('INCOME_END', 'SUPPORT_CEILING', 'TRANSITION', 'EDUCATION', 'EMPLOYMENT', 'HOUSING', 'LOCATION', 'CURRENCY', 'RESERVE'));--> statement-breakpoint
ALTER TABLE "financial_context_revisions" ADD CONSTRAINT "financial_context_amount_check" CHECK (("financial_context_revisions"."dimension" IN ('SUPPORT_CEILING', 'RESERVE')) = ("financial_context_revisions"."amount" IS NOT NULL) AND ("financial_context_revisions"."amount" IS NULL OR "financial_context_revisions"."amount" > 0));--> statement-breakpoint
ALTER TABLE "financial_context_revisions" ADD CONSTRAINT "financial_context_note_check" CHECK ("financial_context_revisions"."dimension" IN ('INCOME_END', 'SUPPORT_CEILING', 'CURRENCY') OR "financial_context_revisions"."note" IS NOT NULL);--> statement-breakpoint
-- As in 0083, and a reserve names an own bucket that does not wait for a card.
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
	IF NEW.midas_bucket_id IS NOT NULL AND NOT EXISTS (
		SELECT 1 FROM "midas_buckets"
		 WHERE id = NEW.midas_bucket_id AND user_id = NEW.user_id AND bucket_type <> 'CREDIT_CARD_RESERVE'
	) THEN
		RAISE EXCEPTION 'financial context reserve cannot use this bucket';
	END IF;
	RETURN NEW;
END;
$$ LANGUAGE plpgsql;
