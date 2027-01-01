-- Refunds of purchases. A refund is a canonical transaction of its own kind
-- (PURCHASE_REFUND); its payload names the purchase, and, for a shared one, the
-- records that give each person the own part back.
CREATE OR REPLACE FUNCTION fn_active_purchase_refunds(p_user_id uuid)
RETURNS TABLE (transaction_id uuid, payload jsonb) AS $$
	SELECT t.id, r.payload
	  FROM "canonical_transactions" t
	  JOIN LATERAL (
		SELECT operation, payload FROM "transaction_revisions"
		 WHERE transaction_id = t.id ORDER BY revision_no DESC LIMIT 1
	  ) r ON r.operation <> 'VOID'
	 WHERE t.user_id = p_user_id AND t.kind = 'PURCHASE_REFUND';
$$ LANGUAGE sql;
--> statement-breakpoint
-- The refunds of a purchase never exceed it, and what a refund was made from
-- does not change while the refund stands. The lock on the purchase puts a
-- refund, another refund, a correction and a cancel in one order.
CREATE OR REPLACE FUNCTION trg_fn_guard_purchase_refund()
RETURNS TRIGGER AS $$
DECLARE
	v_kind text;
	v_purchase_id uuid;
	v_purchase RECORD;
	v_total numeric;
BEGIN
	SELECT kind INTO v_kind FROM "canonical_transactions" WHERE id = NEW.transaction_id;

	IF v_kind = 'PURCHASE_REFUND' THEN
		IF NEW.operation = 'VOID' THEN
			RETURN NEW;
		END IF;
		IF NEW.operation <> 'CREATE' THEN
			RAISE EXCEPTION 'A refund is recorded or undone, never changed';
		END IF;
		v_purchase_id := (NEW.payload->>'purchaseTransactionId')::uuid;
		PERFORM 1 FROM "canonical_transactions"
		 WHERE id = v_purchase_id AND user_id = NEW.user_id
		   AND kind IN ('CREDIT_CARD_PURCHASE', 'MANUAL_EXPENSE')
		   FOR UPDATE;
		IF NOT FOUND THEN
			RAISE EXCEPTION 'REFUND_PURCHASE_NOT_FOUND: % is not a purchase of the user', v_purchase_id;
		END IF;
		SELECT operation, payload, occurred_at INTO v_purchase
		  FROM "transaction_revisions"
		 WHERE transaction_id = v_purchase_id ORDER BY revision_no DESC LIMIT 1;
		IF NOT FOUND OR v_purchase.operation = 'VOID' THEN
			RAISE EXCEPTION 'REFUND_PURCHASE_NOT_FOUND: purchase % is cancelled', v_purchase_id;
		END IF;
		IF (NEW.occurred_at AT TIME ZONE 'Europe/Istanbul')::date
		   < (v_purchase.occurred_at AT TIME ZONE 'Europe/Istanbul')::date THEN
			RAISE EXCEPTION 'REFUND_BEFORE_PURCHASE: purchase %', v_purchase_id;
		END IF;
		IF (COALESCE((NEW.payload->>'amount')::numeric, 0) > 0) IS NOT TRUE THEN
			RAISE EXCEPTION 'A refund has an amount above zero';
		END IF;
		IF jsonb_typeof(NEW.payload->'people') IS DISTINCT FROM 'array'
		   OR jsonb_typeof(NEW.payload->'amount') IS DISTINCT FROM 'string'
		   OR NEW.payload->>'amount' !~ '^[0-9]+[.][0-9]{2}$' THEN
			RAISE EXCEPTION 'A refund has an exact amount and a list of people';
		END IF;
		IF (jsonb_typeof(NEW.payload->'userShare') = 'string'
		    AND NEW.payload->>'userShare' ~ '^[0-9]+[.][0-9]{2}$'
		    AND (NEW.payload->>'userShare')::numeric + (
			SELECT COALESCE(SUM((p->>'amount')::numeric), 0)
			  FROM jsonb_array_elements(NEW.payload->'people') p
		   ) = (NEW.payload->>'amount')::numeric
		    AND NOT EXISTS (
			SELECT 1 FROM jsonb_array_elements(NEW.payload->'people') p
			 WHERE (jsonb_typeof(p->'amount') = 'string'
			    AND p->>'amount' ~ '^[0-9]+[.][0-9]{2}$'
			    AND (p->>'amount')::numeric > 0) IS NOT TRUE
		   )) IS NOT TRUE THEN
			RAISE EXCEPTION 'The parts of a refund are not the whole refund';
		END IF;
		IF NEW.payload->>'purchaseId' IS DISTINCT FROM v_purchase_id::text
		   AND NOT EXISTS (
			SELECT 1 FROM "credit_card_liability_events"
			 WHERE id::text = NEW.payload->>'purchaseId'
			   AND canonical_transaction_id = v_purchase_id
		   ) THEN
			RAISE EXCEPTION 'The two names of the purchase of a refund do not agree';
		END IF;
		-- The new revision is already in the table and counts here.
		SELECT SUM((f.payload->>'amount')::numeric) INTO v_total
		  FROM fn_active_purchase_refunds(NEW.user_id) f
		 WHERE f.payload->>'purchaseTransactionId' = v_purchase_id::text;
		IF (v_total <= (v_purchase.payload->>'amount')::numeric) IS NOT TRUE THEN
			RAISE EXCEPTION 'REFUND_TOO_MUCH: % of purchase %', v_total, v_purchase_id;
		END IF;
		RETURN NEW;
	END IF;

	IF v_kind = 'CREDIT_CARD_PURCHASE_SPLIT' THEN
		PERFORM 1 FROM "canonical_transactions"
		 WHERE id = (
			SELECT canonical_transaction_id FROM "credit_card_liability_events"
			 WHERE id = (NEW.payload->>'purchaseEventId')::uuid
		 ) FOR UPDATE;
	ELSIF NEW.operation = 'CREATE' THEN
		RETURN NEW;
	END IF;
	IF EXISTS (
		SELECT 1 FROM fn_active_purchase_refunds(NEW.user_id) f
		 WHERE f.payload->>'purchaseTransactionId' = NEW.transaction_id::text
		    OR (v_kind = 'CREDIT_CARD_PURCHASE_SPLIT'
			AND f.payload->>'purchaseId' = NEW.payload->>'purchaseEventId')
		    OR EXISTS (
			SELECT 1 FROM jsonb_array_elements(f.payload->'people') p
			 WHERE NEW.transaction_id::text
			    IN (p->>'settlementTransactionId', p->>'owedTransactionId')
		    )
	) THEN
		RAISE EXCEPTION 'PURCHASE_HAS_REFUND: transaction %', NEW.transaction_id;
	END IF;
	RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER trg_guard_purchase_refund
AFTER INSERT ON "transaction_revisions"
FOR EACH ROW EXECUTE FUNCTION trg_fn_guard_purchase_refund();
--> statement-breakpoint
-- Same function as in 0027, but a card may be in credit by what was refunded
-- to it: a refund can come after the card was paid.
CREATE OR REPLACE FUNCTION trg_fn_guard_cc_liability_non_negative()
RETURNS TRIGGER AS $$
DECLARE
	v_user_id uuid;
	v_balance NUMERIC;
	v_refunded NUMERIC;
BEGIN
	SELECT user_id INTO v_user_id
	  FROM credit_card_ledger_links WHERE ledger_account_id = NEW.account_id;
	IF NOT FOUND THEN
		RETURN NULL;
	END IF;

	SELECT COALESCE(SUM(jl.credit) - SUM(jl.debit), 0.00)
	  INTO v_balance
	  FROM journal_lines jl
	  JOIN journal_entries je ON jl.journal_entry_id = je.id
	 WHERE jl.account_id = NEW.account_id
	   AND je.status = 'POSTED';

	IF v_balance < 0.00 THEN
		SELECT COALESCE(SUM((f.payload->>'amount')::numeric), 0.00) INTO v_refunded
		  FROM fn_active_purchase_refunds(v_user_id) f
		 WHERE f.payload->>'destinationAccountId' = NEW.account_id::text;
		IF v_balance < -v_refunded THEN
			RAISE EXCEPTION 'Credit card liability account % balance cannot be negative, current balance is %',
				NEW.account_id, v_balance;
		END IF;
	END IF;

	RETURN NULL;
END;
$$ LANGUAGE plpgsql;
