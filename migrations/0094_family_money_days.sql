ALTER TABLE "import_duplicate_candidates" DROP CONSTRAINT "import_duplicate_candidates_type_check";--> statement-breakpoint
ALTER TABLE "import_duplicate_candidates" DROP CONSTRAINT "import_duplicate_candidates_reason_check";--> statement-breakpoint
ALTER TABLE "import_duplicate_candidates" ADD CONSTRAINT "import_duplicate_candidates_type_check" CHECK ("import_duplicate_candidates"."candidate_type" IN ('IMPORT_ROW', 'CREDIT_CARD_PURCHASE', 'INCOME_RECEIPT', 'FAMILY_MONEY'));--> statement-breakpoint
ALTER TABLE "import_duplicate_candidates" ADD CONSTRAINT "import_duplicate_candidates_reason_check" CHECK ("import_duplicate_candidates"."reason_code" IN ('SAME_CARD_DATE_AMOUNT', 'SAME_CARD_DATE_AMOUNT_MERCHANT', 'SAME_INCOME_SOURCE_DATE_AMOUNT', 'SAME_ACCOUNT_DATE_AMOUNT', 'SAME_BATCH_SEMANTICS'));--> statement-breakpoint
-- As in 0092, but the sum must hold on every day and not only in total.
CREATE OR REPLACE FUNCTION trg_fn_family_money_chain()
RETURNS TRIGGER AS $$
DECLARE
	v_previous "family_money_revisions"%ROWTYPE;
	v_purchase "family_funded_consumption_revisions"%ROWTYPE;
	v_repaid numeric;
	v_held numeric;
BEGIN
	SELECT * INTO v_previous FROM "family_money_revisions"
	 WHERE entry_id = NEW.entry_id ORDER BY revision_no DESC LIMIT 1;
	IF NEW.operation = 'CREATE' THEN
		IF FOUND THEN
			RAISE EXCEPTION 'family money entry exists already';
		END IF;
	ELSIF v_previous.id IS NULL
		OR v_previous.operation <> 'CREATE'
		OR (v_previous.user_id, v_previous.kind, v_previous.amount, v_previous.occurred_on)
			IS DISTINCT FROM (NEW.user_id, NEW.kind, NEW.amount, NEW.occurred_on)
		OR (v_previous.consumption_id, v_previous.route, v_previous.asset_account_id, v_previous.transaction_id)
			IS DISTINCT FROM (NEW.consumption_id, NEW.route, NEW.asset_account_id, NEW.transaction_id) THEN
		RAISE EXCEPTION 'a family money entry can only be withdrawn once, unchanged';
	END IF;
	IF NEW.asset_account_id IS NOT NULL AND (
		NOT EXISTS (SELECT 1 FROM ledger_accounts a WHERE a.id = NEW.asset_account_id AND a.user_id = NEW.user_id AND a.account_type = 'ASSET')
		OR NOT EXISTS (SELECT 1 FROM canonical_transactions t WHERE t.id = NEW.transaction_id AND t.user_id = NEW.user_id)
	) THEN
		RAISE EXCEPTION 'family money account or transaction does not belong to the user';
	END IF;
	IF NEW.operation = 'CREATE' AND NEW.kind = 'REPAYMENT' THEN
		SELECT * INTO v_purchase FROM "family_funded_consumption_revisions"
		 WHERE consumption_id = NEW.consumption_id AND user_id = NEW.user_id
		 ORDER BY revision_no DESC LIMIT 1;
		SELECT coalesce(sum(m.amount), 0) INTO v_repaid FROM "family_money_revisions" m
		 WHERE m.consumption_id = NEW.consumption_id AND m.operation = 'CREATE'
		   AND NOT EXISTS (SELECT 1 FROM "family_money_revisions" v WHERE v.entry_id = m.entry_id AND v.operation = 'VOID');
		IF v_purchase.id IS NULL OR v_purchase.operation = 'VOID' OR v_purchase.beneficiary <> 'OTHER'
			OR v_repaid + NEW.amount > v_purchase.amount THEN
			RAISE EXCEPTION 'family money exceeds an open purchase for another person';
		END IF;
	END IF;
	-- The lowest sum of any day, with this entry added or taken away.
	SELECT coalesce(min(running), 0) INTO v_held FROM (
		SELECT sum(signed) OVER (ORDER BY occurred_on) AS running FROM (
			SELECT m.occurred_on, CASE WHEN m.kind = 'HANDOVER' THEN -m.amount ELSE m.amount END AS signed
			  FROM "family_money_revisions" m
			 WHERE m.user_id = NEW.user_id AND m.asset_account_id IS NOT NULL AND m.operation = 'CREATE'
			   AND m.entry_id <> NEW.entry_id
			   AND NOT EXISTS (SELECT 1 FROM "family_money_revisions" v WHERE v.entry_id = m.entry_id AND v.operation = 'VOID')
			UNION ALL
			SELECT NEW.occurred_on, CASE WHEN NEW.kind = 'HANDOVER' THEN -NEW.amount ELSE NEW.amount END
			 WHERE NEW.operation = 'CREATE' AND NEW.asset_account_id IS NOT NULL
		) entries
	) days;
	IF v_held < 0 THEN
		RAISE EXCEPTION 'more family money is passed on than was received';
	END IF;
	RETURN NEW;
END;
$$ LANGUAGE plpgsql;
