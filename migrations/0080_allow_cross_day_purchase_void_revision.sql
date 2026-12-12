-- 0080: allow a PURCHASE VOID revision on a later Istanbul calendar day (G1E-C).
--
-- Defect: migration 0058 (and 0026-0029 before it) required, for EVERY
-- operation, purchase_date = Istanbul date of occurred_at. A VOID revision
-- keeps the original purchase_date but carries its own occurred_at (the
-- cancellation time, which as-of readers use to decide when the VOID became
-- effective), so a purchase could only be voided on the day it was made.
--
-- Change (only this): for operation = 'VOID' the Istanbul-date rule is replaced
-- by "copy the previous revision's purchase fields forward exactly"
-- (purchase_date, amount, budget_category, merchant, description,
-- installment_count). CREATE and UPDATE keep the 0058 rule. Every other check
-- in the function, including the COALESCE missing-JSON-key guards from 0058,
-- the canonical-payload bindings, the revision-chain checks, the user and
-- canonical-revision checks and the FOR UPDATE anchor lock, is carried over
-- verbatim. Forward-only; the function body is replaced, no table changes.

CREATE OR REPLACE FUNCTION trg_fn_guard_cc_liability_event_revision_insert()
RETURNS TRIGGER AS $$
DECLARE
	v_event RECORD;
	v_latest RECORD;
	v_can_tx RECORD;
	v_can_rev RECORD;
	v_expected_purchase_date date;
	v_invalid_key TEXT;
BEGIN
	-- Lock liability event anchor FOR UPDATE
	SELECT * INTO v_event FROM credit_card_liability_events WHERE id = NEW.event_id FOR UPDATE;
	IF NOT FOUND THEN
		RAISE EXCEPTION 'Liability event % not found', NEW.event_id;
	END IF;
	IF v_event.user_id != NEW.user_id THEN
		RAISE EXCEPTION 'Event user_id % does not match revision user_id %', v_event.user_id, NEW.user_id;
	END IF;

	-- Fetch canonical transaction
	SELECT * INTO v_can_tx FROM canonical_transactions WHERE id = v_event.canonical_transaction_id;
	IF NOT FOUND THEN
		RAISE EXCEPTION 'Canonical transaction % not found for event %', v_event.canonical_transaction_id, NEW.event_id;
	END IF;

	-- Verify canonical revision
	SELECT * INTO v_can_rev FROM transaction_revisions WHERE id = NEW.canonical_revision_id;
	IF NOT FOUND THEN
		RAISE EXCEPTION 'Canonical revision % not found', NEW.canonical_revision_id;
	END IF;
	IF v_can_rev.user_id != NEW.user_id THEN
		RAISE EXCEPTION 'Canonical revision user_id % does not match revision user_id %', v_can_rev.user_id, NEW.user_id;
	END IF;
	IF v_can_rev.transaction_id != v_event.canonical_transaction_id THEN
		RAISE EXCEPTION 'Canonical revision transaction_id % does not match event canonical_transaction_id %',
			v_can_rev.transaction_id, v_event.canonical_transaction_id;
	END IF;
	IF v_can_rev.operation != NEW.operation THEN
		RAISE EXCEPTION 'Canonical revision operation % does not match projection operation %',
			v_can_rev.operation, NEW.operation;
	END IF;

	-- Occurred-at binding for CREATE and UPDATE
	IF NEW.operation IN ('CREATE', 'UPDATE') THEN
		IF NEW.occurred_at != v_can_rev.occurred_at THEN
			RAISE EXCEPTION 'Projection occurred_at % must match canonical revision occurred_at %',
				NEW.occurred_at, v_can_rev.occurred_at;
		END IF;
	END IF;

	-- Check latest projection revision
	SELECT id, revision_no, operation, amount, budget_category, merchant, description, installment_count, purchase_date
	INTO v_latest
	FROM credit_card_liability_event_revisions
	WHERE event_id = NEW.event_id
	ORDER BY revision_no DESC
	LIMIT 1;

	IF NEW.revision_no = 1 THEN
		IF v_latest.id IS NOT NULL THEN
			RAISE EXCEPTION 'Event % already has revisions; revision 1 cannot be created again', NEW.event_id;
		END IF;
		IF NEW.previous_revision_id IS NOT NULL THEN
			RAISE EXCEPTION 'First revision must have previous_revision_id NULL';
		END IF;
		IF NEW.operation != 'CREATE' THEN
			RAISE EXCEPTION 'First revision must have operation CREATE, found %', NEW.operation;
		END IF;
	ELSE
		IF v_latest.id IS NULL THEN
			RAISE EXCEPTION 'No predecessor revision exists for event %', NEW.event_id;
		END IF;
		IF NEW.previous_revision_id IS NULL THEN
			RAISE EXCEPTION 'Revision % must have non-null previous_revision_id', NEW.revision_no;
		END IF;
		IF NEW.previous_revision_id != v_latest.id THEN
			RAISE EXCEPTION 'Previous revision % is not current latest revision % of event % (branching forbidden)',
				NEW.previous_revision_id, v_latest.id, NEW.event_id;
		END IF;
		IF v_latest.revision_no != (NEW.revision_no - 1) THEN
			RAISE EXCEPTION 'Latest revision_no % is not predecessor of %', v_latest.revision_no, NEW.revision_no;
		END IF;
		IF v_latest.operation = 'VOID' THEN
			RAISE EXCEPTION 'Cannot create revision on VOID event %', NEW.event_id;
		END IF;

		IF NEW.operation = 'CREATE' THEN
			RAISE EXCEPTION 'Cannot use CREATE operation on subsequent revision %', NEW.revision_no;
		END IF;
	END IF;

	-- Validate field rules and canonical JSON payload according to event_type
	IF v_event.event_type = 'PURCHASE' THEN
		IF v_can_tx.kind != 'CREDIT_CARD_PURCHASE' THEN
			RAISE EXCEPTION 'PURCHASE canonical transaction must have kind CREDIT_CARD_PURCHASE, found %', v_can_tx.kind;
		END IF;

		-- Key set whitelisting
		SELECT k INTO v_invalid_key
		FROM jsonb_object_keys(v_can_rev.payload) AS k
		WHERE k NOT IN (
			'eventId', 'cardId', 'amount', 'purchaseCategory',
			'shortTermGoalId', 'merchant', 'description',
			'installmentCount', 'purchaseDate'
		)
		LIMIT 1;

		IF v_invalid_key IS NOT NULL THEN
			RAISE EXCEPTION 'Unexpected key % in CREDIT_CARD_PURCHASE canonical payload', v_invalid_key;
		END IF;

		IF NEW.budget_category IS NULL THEN
			RAISE EXCEPTION 'PURCHASE revision requires budget_category';
		END IF;
		IF NEW.purchase_date IS NULL THEN
			RAISE EXCEPTION 'PURCHASE revision requires purchase_date';
		END IF;
		IF NEW.operation = 'VOID' THEN
			-- A VOID revision's occurred_at is the CANCELLATION time. It is not
			-- the purchase time, so it need not fall on purchase_date's Istanbul
			-- calendar day. Instead a VOID may not change any purchase field:
			-- it must copy the previous revision forward exactly.
			IF NEW.purchase_date IS DISTINCT FROM v_latest.purchase_date THEN
				RAISE EXCEPTION 'VOID revision purchase_date % must equal previous revision purchase_date %',
					NEW.purchase_date, v_latest.purchase_date;
			END IF;
			IF NEW.amount IS DISTINCT FROM v_latest.amount
			   OR NEW.budget_category IS DISTINCT FROM v_latest.budget_category
			   OR NEW.merchant IS DISTINCT FROM v_latest.merchant
			   OR NEW.description IS DISTINCT FROM v_latest.description
			   OR NEW.installment_count IS DISTINCT FROM v_latest.installment_count THEN
				RAISE EXCEPTION 'VOID revision must copy forward the previous revision purchase fields exactly (event %)',
					NEW.event_id;
			END IF;
		ELSE
			-- CREATE and UPDATE: unchanged rule from migration 0058.
			v_expected_purchase_date := (NEW.occurred_at AT TIME ZONE 'Europe/Istanbul')::date;
			IF NEW.purchase_date != v_expected_purchase_date THEN
				RAISE EXCEPTION 'purchase_date % must match Istanbul date % from occurred_at %',
					NEW.purchase_date, v_expected_purchase_date, NEW.occurred_at;
			END IF;
		END IF;

		-- Exact canonical payload binding: eventId, cardId, amount, purchaseCategory, purchaseDate
		-- (COALESCE guards against a missing key producing a NULL-vs-NULL IF that silently passes)
		IF COALESCE(jsonb_typeof(v_can_rev.payload->'eventId'), '') != 'string' OR
		   v_can_rev.payload->>'eventId' != NEW.event_id::text THEN
			RAISE EXCEPTION 'Canonical payload eventId % does not match liability event %',
				v_can_rev.payload->>'eventId', NEW.event_id;
		END IF;

		IF COALESCE(jsonb_typeof(v_can_rev.payload->'cardId'), '') != 'string' OR
		   v_can_rev.payload->>'cardId' != v_event.credit_card_id::text THEN
			RAISE EXCEPTION 'Canonical payload cardId % does not match event cardId %',
				v_can_rev.payload->>'cardId', v_event.credit_card_id;
		END IF;

		IF COALESCE(jsonb_typeof(v_can_rev.payload->'amount'), '') != 'string' OR
		   v_can_rev.payload->>'amount' != NEW.amount::text THEN
			RAISE EXCEPTION 'Canonical payload amount % does not match revision amount %',
				v_can_rev.payload->>'amount', NEW.amount;
		END IF;

		IF COALESCE(jsonb_typeof(v_can_rev.payload->'purchaseCategory'), '') != 'string' OR
		   v_can_rev.payload->>'purchaseCategory' != NEW.budget_category THEN
			RAISE EXCEPTION 'Canonical payload purchaseCategory % does not match revision budget_category %',
				v_can_rev.payload->>'purchaseCategory', NEW.budget_category;
		END IF;

		IF COALESCE(jsonb_typeof(v_can_rev.payload->'purchaseDate'), '') != 'string' OR
		   v_can_rev.payload->>'purchaseDate' != NEW.purchase_date::text THEN
			RAISE EXCEPTION 'Canonical payload purchaseDate % does not match revision purchase_date %',
				v_can_rev.payload->>'purchaseDate', NEW.purchase_date;
		END IF;

		-- Merchant binding
		IF NEW.merchant IS NULL THEN
			IF v_can_rev.payload->'merchant' IS NOT NULL AND jsonb_typeof(v_can_rev.payload->'merchant') != 'null' THEN
				RAISE EXCEPTION 'Canonical payload merchant must be null when projection merchant is null';
			END IF;
		ELSE
			IF COALESCE(jsonb_typeof(v_can_rev.payload->'merchant'), '') != 'string' OR
			   v_can_rev.payload->>'merchant' != NEW.merchant THEN
				RAISE EXCEPTION 'Canonical payload merchant % does not match revision merchant %',
					v_can_rev.payload->>'merchant', NEW.merchant;
			END IF;
		END IF;

		-- Description binding
		IF NEW.description IS NULL THEN
			IF v_can_rev.payload->'description' IS NOT NULL AND jsonb_typeof(v_can_rev.payload->'description') != 'null' THEN
				RAISE EXCEPTION 'Canonical payload description must be null when projection description is null';
			END IF;
		ELSE
			IF COALESCE(jsonb_typeof(v_can_rev.payload->'description'), '') != 'string' OR
			   v_can_rev.payload->>'description' != NEW.description THEN
				RAISE EXCEPTION 'Canonical payload description % does not match revision description %',
					v_can_rev.payload->>'description', NEW.description;
			END IF;
		END IF;

		-- Installment count binding
		IF NEW.installment_count IS NULL THEN
			IF v_can_rev.payload->'installmentCount' IS NOT NULL AND jsonb_typeof(v_can_rev.payload->'installmentCount') != 'null' THEN
				RAISE EXCEPTION 'Canonical payload installmentCount must be null when projection installment_count is null';
			END IF;
		ELSE
			IF COALESCE(jsonb_typeof(v_can_rev.payload->'installmentCount'), '') != 'number' OR
			   (v_can_rev.payload->>'installmentCount')::int != NEW.installment_count THEN
				RAISE EXCEPTION 'Canonical payload installmentCount % does not match revision installment_count %',
					v_can_rev.payload->>'installmentCount', NEW.installment_count;
			END IF;
		END IF;

	ELSIF v_event.event_type = 'OPENING_BALANCE' THEN
		IF v_can_tx.kind != 'CREDIT_CARD_OPENING_BALANCE' THEN
			RAISE EXCEPTION 'OPENING_BALANCE canonical transaction must have kind CREDIT_CARD_OPENING_BALANCE, found %', v_can_tx.kind;
		END IF;

		-- Key set whitelisting
		SELECT k INTO v_invalid_key
		FROM jsonb_object_keys(v_can_rev.payload) AS k
		WHERE k NOT IN ('eventId', 'cardId', 'amount', 'description')
		LIMIT 1;

		IF v_invalid_key IS NOT NULL THEN
			RAISE EXCEPTION 'Unexpected key % in CREDIT_CARD_OPENING_BALANCE canonical payload', v_invalid_key;
		END IF;

		IF NEW.budget_category IS NOT NULL THEN
			RAISE EXCEPTION 'OPENING_BALANCE revision must have budget_category NULL';
		END IF;
		IF NEW.purchase_date IS NOT NULL THEN
			RAISE EXCEPTION 'OPENING_BALANCE revision must have purchase_date NULL';
		END IF;
		IF NEW.installment_count IS NOT NULL THEN
			RAISE EXCEPTION 'OPENING_BALANCE revision must have installment_count NULL';
		END IF;
		IF NEW.merchant IS NOT NULL THEN
			RAISE EXCEPTION 'OPENING_BALANCE revision must have merchant NULL';
		END IF;

		-- Exact canonical payload binding: eventId, cardId, amount
		IF COALESCE(jsonb_typeof(v_can_rev.payload->'eventId'), '') != 'string' OR
		   v_can_rev.payload->>'eventId' != NEW.event_id::text THEN
			RAISE EXCEPTION 'Canonical payload eventId % does not match liability event %',
				v_can_rev.payload->>'eventId', NEW.event_id;
		END IF;

		IF COALESCE(jsonb_typeof(v_can_rev.payload->'cardId'), '') != 'string' OR
		   v_can_rev.payload->>'cardId' != v_event.credit_card_id::text THEN
			RAISE EXCEPTION 'Canonical payload cardId % does not match event cardId %',
				v_can_rev.payload->>'cardId', v_event.credit_card_id;
		END IF;

		IF COALESCE(jsonb_typeof(v_can_rev.payload->'amount'), '') != 'string' OR
		   v_can_rev.payload->>'amount' != NEW.amount::text THEN
			RAISE EXCEPTION 'Canonical payload amount % does not match revision amount %',
				v_can_rev.payload->>'amount', NEW.amount;
		END IF;

		-- Description binding
		IF NEW.description IS NULL THEN
			IF v_can_rev.payload->'description' IS NOT NULL AND jsonb_typeof(v_can_rev.payload->'description') != 'null' THEN
				RAISE EXCEPTION 'Canonical payload description must be null when projection description is null';
			END IF;
		ELSE
			IF COALESCE(jsonb_typeof(v_can_rev.payload->'description'), '') != 'string' OR
			   v_can_rev.payload->>'description' != NEW.description THEN
				RAISE EXCEPTION 'Canonical payload description % does not match revision description %',
					v_can_rev.payload->>'description', NEW.description;
			END IF;
		END IF;

		-- Purchase-only fields must be null/absent
		IF v_can_rev.payload->'purchaseCategory' IS NOT NULL AND jsonb_typeof(v_can_rev.payload->'purchaseCategory') != 'null' THEN
			RAISE EXCEPTION 'OPENING_BALANCE canonical payload cannot contain purchaseCategory';
		END IF;
		IF v_can_rev.payload->'purchaseDate' IS NOT NULL AND jsonb_typeof(v_can_rev.payload->'purchaseDate') != 'null' THEN
			RAISE EXCEPTION 'OPENING_BALANCE canonical payload cannot contain purchaseDate';
		END IF;
		IF v_can_rev.payload->'installmentCount' IS NOT NULL AND jsonb_typeof(v_can_rev.payload->'installmentCount') != 'null' THEN
			RAISE EXCEPTION 'OPENING_BALANCE canonical payload cannot contain installmentCount';
		END IF;
		IF v_can_rev.payload->'merchant' IS NOT NULL AND jsonb_typeof(v_can_rev.payload->'merchant') != 'null' THEN
			RAISE EXCEPTION 'OPENING_BALANCE canonical payload cannot contain merchant';
		END IF;
		IF v_can_rev.payload->'shortTermGoalId' IS NOT NULL AND jsonb_typeof(v_can_rev.payload->'shortTermGoalId') != 'null' THEN
			RAISE EXCEPTION 'OPENING_BALANCE canonical payload cannot contain shortTermGoalId';
		END IF;
	END IF;

	RETURN NEW;
END;
$$ LANGUAGE plpgsql;
