-- A bank statement can have a refund as a line of its own, and the bank row of a
-- refund into an account asks before it becomes income.
ALTER TABLE "credit_card_statement_reconciliation_components" DROP CONSTRAINT "ccsrc_adjustment_kind_check";--> statement-breakpoint
ALTER TABLE "import_duplicate_candidates" DROP CONSTRAINT "import_duplicate_candidates_type_check";--> statement-breakpoint
ALTER TABLE "credit_card_statement_reconciliation_components" ADD CONSTRAINT "ccsrc_adjustment_kind_check" CHECK ("credit_card_statement_reconciliation_components"."adjustment_kind" IS NULL OR "credit_card_statement_reconciliation_components"."adjustment_kind" IN ('FEE', 'INTEREST', 'CARRY_OVER', 'FX_ADJUSTMENT', 'REFUND', 'OTHER'));--> statement-breakpoint
ALTER TABLE "import_duplicate_candidates" ADD CONSTRAINT "import_duplicate_candidates_type_check" CHECK ("import_duplicate_candidates"."candidate_type" IN ('IMPORT_ROW', 'CREDIT_CARD_PURCHASE', 'INCOME_RECEIPT', 'FAMILY_MONEY', 'PURCHASE_REFUND'));
--> statement-breakpoint
-- Same function as in 0065, but a refund line of the bank lowers the sum.
CREATE OR REPLACE FUNCTION trg_fn_guard_ccsr_seal_insert()
RETURNS trigger AS $$
DECLARE
  v_rev RECORD;
  v_sum numeric(18,2);
  v_count integer;
BEGIN
  SELECT * INTO v_rev FROM credit_card_statement_reconciliation_revisions WHERE id = NEW.reconciliation_revision_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'credit_card_statement_reconciliation_revisions row % not found for seal', NEW.reconciliation_revision_id;
  END IF;
  IF v_rev.operation NOT IN ('CREATE', 'SUPERSEDE') THEN
    RAISE EXCEPTION 'only CREATE / SUPERSEDE reconciliation revisions may be sealed, got %', v_rev.operation;
  END IF;

  SELECT COALESCE(SUM(CASE WHEN adjustment_kind = 'REFUND' THEN -amount ELSE amount END), 0)::numeric(18,2), COUNT(*)::integer
    INTO v_sum, v_count
    FROM credit_card_statement_reconciliation_components
    WHERE reconciliation_revision_id = NEW.reconciliation_revision_id;

  IF v_count < 1 THEN
    RAISE EXCEPTION 'reconciliation revision % has no components to seal', NEW.reconciliation_revision_id;
  END IF;
  IF v_count != v_rev.component_count THEN
    RAISE EXCEPTION 'sealed component count % does not match declared component_count %', v_count, v_rev.component_count;
  END IF;
  IF v_sum != v_rev.reconciled_statement_amount THEN
    RAISE EXCEPTION 'reconciliation component sum % does not equal reconciled_statement_amount %', v_sum, v_rev.reconciled_statement_amount;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
