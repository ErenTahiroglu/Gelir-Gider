-- The owner can correct the name and the expected amount of an income source.
-- Every earlier value stays in "corrections", which only this trigger writes.
-- All other fields stay as they were: another kind of income is another source.
ALTER TABLE "income_sources" ADD COLUMN "corrections" jsonb DEFAULT '[]'::jsonb NOT NULL;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION trg_fn_protect_income_sources()
RETURNS TRIGGER AS $$
BEGIN
	IF TG_OP = 'DELETE' THEN
		RAISE EXCEPTION 'Income sources cannot be deleted';
	END IF;
	IF OLD.archived_at IS NOT NULL THEN
		RAISE EXCEPTION 'Archived income source cannot be changed or unarchived';
	END IF;
	-- As in 0031: the app needs its own source for what people pay too much.
	IF EXISTS (SELECT 1 FROM people_system_income_links WHERE income_source_id = OLD.id) THEN
		RAISE EXCEPTION 'Income source % is linked to a People system income role', OLD.id;
	END IF;
	IF (to_jsonb(OLD) - ARRAY['name', 'expected_monthly_amount', 'archived_at'])
	   IS DISTINCT FROM
	   (to_jsonb(NEW) - ARRAY['name', 'expected_monthly_amount', 'archived_at']) THEN
		RAISE EXCEPTION 'Only the name and the expected amount of an income source can be corrected';
	END IF;
	IF OLD.name IS DISTINCT FROM NEW.name OR
	   OLD.expected_monthly_amount IS DISTINCT FROM NEW.expected_monthly_amount THEN
		NEW.corrections := OLD.corrections || jsonb_build_array(jsonb_build_object(
			'name', OLD.name,
			'expectedMonthlyAmount', OLD.expected_monthly_amount::text,
			'correctedAt', now()
		));
	END IF;
	RETURN NEW;
END;
$$ LANGUAGE plpgsql;
