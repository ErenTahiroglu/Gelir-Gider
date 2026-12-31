-- Same function as in 0055, but a row whose mappings are complete may now be a
-- possible duplicate: the owner is asked before it is recorded.
CREATE OR REPLACE FUNCTION trg_fn_guard_import_mutation_receipts_integrity()
RETURNS TRIGGER AS $$
DECLARE
	v_row RECORD;
	v_rev RECORD;
	v_res RECORD;
BEGIN
	-- 1. Row lookup and user match
	SELECT * INTO v_row FROM "import_rows" WHERE id = NEW.import_row_id;
	IF NOT FOUND THEN
		RAISE EXCEPTION 'Import row % not found for receipt %', NEW.import_row_id, NEW.id;
	END IF;

	IF v_row.user_id IS DISTINCT FROM NEW.user_id THEN
		RAISE EXCEPTION 'User ID mismatch between import row % and receipt %', v_row.id, NEW.id;
	END IF;

	-- 2. Revision lookup and ownership match
	SELECT * INTO v_rev FROM "import_row_revisions" WHERE id = NEW.import_row_revision_id;
	IF NOT FOUND THEN
		RAISE EXCEPTION 'Import revision % not found for receipt %', NEW.import_row_revision_id, NEW.id;
	END IF;

	IF v_rev.import_row_id IS DISTINCT FROM NEW.import_row_id THEN
		RAISE EXCEPTION 'Revision % does not belong to receipt import row %', v_rev.id, NEW.import_row_id;
	END IF;

	IF v_rev.user_id IS DISTINCT FROM NEW.user_id THEN
		RAISE EXCEPTION 'User ID mismatch between revision % and receipt %', v_rev.id, NEW.id;
	END IF;

	-- 3. Idempotency key exact match
	IF v_rev.idempotency_key IS DISTINCT FROM NEW.idempotency_key THEN
		RAISE EXCEPTION 'Receipt idempotency key % does not match revision idempotency key %', NEW.idempotency_key, v_rev.idempotency_key;
	END IF;

	-- 4. Operation to revision operation/status mapping
	IF NEW.operation = 'APPLY' THEN
		IF v_rev.operation <> 'APPLY' OR v_rev.status NOT IN ('APPLIED', 'EXACT_DUPLICATE') THEN
			RAISE EXCEPTION 'Receipt operation APPLY mapped to invalid revision operation % / status %', v_rev.operation, v_rev.status;
		END IF;
	ELSIF NEW.operation = 'LINK_EXISTING' THEN
		IF v_rev.operation <> 'LINK' OR v_rev.status NOT IN ('LINKED_EXISTING', 'EXACT_DUPLICATE') THEN
			RAISE EXCEPTION 'Receipt operation LINK_EXISTING mapped to invalid revision operation % / status %', v_rev.operation, v_rev.status;
		END IF;
	ELSIF NEW.operation = 'SKIP' THEN
		IF v_rev.operation <> 'SKIP' OR v_rev.status <> 'SKIPPED' THEN
			RAISE EXCEPTION 'Receipt operation SKIP mapped to invalid revision operation % / status %', v_rev.operation, v_rev.status;
		END IF;
	ELSIF NEW.operation = 'CONFIRM_IMPORT' THEN
		IF v_rev.operation <> 'RESOLVE' OR v_rev.status <> 'READY' THEN
			RAISE EXCEPTION 'Receipt operation CONFIRM_IMPORT mapped to invalid revision operation % / status %', v_rev.operation, v_rev.status;
		END IF;
	ELSIF NEW.operation = 'RESOLVE_MAPPINGS' THEN
		IF v_rev.operation <> 'RESOLVE' OR v_rev.status NOT IN ('READY', 'NEEDS_REVIEW', 'POSSIBLE_DUPLICATE', 'EXACT_DUPLICATE') THEN
			RAISE EXCEPTION 'Receipt operation RESOLVE_MAPPINGS mapped to invalid revision operation % / status %', v_rev.operation, v_rev.status;
		END IF;
	ELSE
		RAISE EXCEPTION 'Unknown receipt operation %', NEW.operation;
	END IF;

	-- 5. Result binding & result_kind exactness
	IF v_rev.status IN ('APPLIED', 'LINKED_EXISTING', 'EXACT_DUPLICATE') THEN
		IF NEW.import_row_result_id IS NULL THEN
			RAISE EXCEPTION 'Receipt for terminal revision % (status %) must have non-null import_row_result_id', v_rev.id, v_rev.status;
		END IF;

		SELECT * INTO v_res FROM "import_row_results" WHERE id = NEW.import_row_result_id;
		IF NOT FOUND THEN
			RAISE EXCEPTION 'Referenced import_row_results % not found for receipt %', NEW.import_row_result_id, NEW.id;
		END IF;

		IF v_res.import_row_id IS DISTINCT FROM NEW.import_row_id OR v_res.user_id IS DISTINCT FROM NEW.user_id THEN
			RAISE EXCEPTION 'Result % does not belong to same row/user as receipt %', v_res.id, NEW.id;
		END IF;

		IF NEW.operation = 'APPLY' AND v_rev.status = 'APPLIED' AND v_res.result_kind <> 'CREATED' THEN
			RAISE EXCEPTION 'Receipt APPLY + APPLIED requires result_kind CREATED, found %', v_res.result_kind;
		END IF;

		IF NEW.operation = 'APPLY' AND v_rev.status = 'EXACT_DUPLICATE' AND v_res.result_kind <> 'EXACT_DUPLICATE' THEN
			RAISE EXCEPTION 'Receipt APPLY + EXACT_DUPLICATE requires result_kind EXACT_DUPLICATE, found %', v_res.result_kind;
		END IF;

		IF NEW.operation = 'LINK_EXISTING' AND v_rev.status = 'LINKED_EXISTING' AND v_res.result_kind <> 'LINKED_EXISTING' THEN
			RAISE EXCEPTION 'Receipt LINK_EXISTING + LINKED_EXISTING requires result_kind LINKED_EXISTING, found %', v_res.result_kind;
		END IF;

		IF NEW.operation = 'LINK_EXISTING' AND v_rev.status = 'EXACT_DUPLICATE' AND v_res.result_kind <> 'EXACT_DUPLICATE' THEN
			RAISE EXCEPTION 'Receipt LINK_EXISTING + EXACT_DUPLICATE requires result_kind EXACT_DUPLICATE, found %', v_res.result_kind;
		END IF;

		IF NEW.operation = 'RESOLVE_MAPPINGS' AND v_rev.status = 'EXACT_DUPLICATE' AND v_res.result_kind <> 'EXACT_DUPLICATE' THEN
			RAISE EXCEPTION 'Receipt RESOLVE_MAPPINGS + EXACT_DUPLICATE requires result_kind EXACT_DUPLICATE, found %', v_res.result_kind;
		END IF;
	ELSE
		IF NEW.import_row_result_id IS NOT NULL THEN
			RAISE EXCEPTION 'Receipt for non-terminal revision % (status %) must have NULL import_row_result_id', v_rev.id, v_rev.status;
		END IF;
	END IF;

	RETURN NEW;
END;
$$ LANGUAGE plpgsql;
