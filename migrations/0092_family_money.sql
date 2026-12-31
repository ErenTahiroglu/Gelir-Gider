CREATE TABLE "family_money_revisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entry_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"revision_no" integer NOT NULL,
	"operation" varchar(10) NOT NULL,
	"kind" varchar(10) NOT NULL,
	"consumption_id" uuid,
	"route" varchar(20),
	"occurred_on" date NOT NULL,
	"amount" numeric(18, 2) NOT NULL,
	"asset_account_id" uuid,
	"transaction_id" uuid,
	"note" varchar(500),
	"idempotency_key" varchar(128) NOT NULL,
	"revision_fingerprint" varchar(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "family_money_amount_check" CHECK ("family_money_revisions"."amount" > 0),
	CONSTRAINT "family_money_operation_check" CHECK (("family_money_revisions"."revision_no" = 1 AND "family_money_revisions"."operation" = 'CREATE') OR ("family_money_revisions"."revision_no" = 2 AND "family_money_revisions"."operation" = 'VOID')),
	CONSTRAINT "family_money_shape_check" CHECK (("family_money_revisions"."kind" = 'REPAYMENT' AND "family_money_revisions"."consumption_id" IS NOT NULL AND "family_money_revisions"."route" IS NOT NULL
				AND (("family_money_revisions"."route" = 'DIRECT_TO_FAMILY' AND "family_money_revisions"."asset_account_id" IS NULL AND "family_money_revisions"."transaction_id" IS NULL)
					OR ("family_money_revisions"."route" = 'VIA_OWNER' AND "family_money_revisions"."asset_account_id" IS NOT NULL AND "family_money_revisions"."transaction_id" IS NOT NULL)))
				OR ("family_money_revisions"."kind" = 'HANDOVER' AND "family_money_revisions"."consumption_id" IS NULL AND "family_money_revisions"."route" IS NULL
					AND "family_money_revisions"."asset_account_id" IS NOT NULL AND "family_money_revisions"."transaction_id" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "budget_v3_reports" DROP CONSTRAINT "budget_v3_report_supersede_check";--> statement-breakpoint
ALTER TABLE "family_funded_consumption_revisions" ADD COLUMN "beneficiary_name" varchar(100);--> statement-breakpoint
ALTER TABLE "family_money_revisions" ADD CONSTRAINT "family_money_revisions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "family_money_revisions" ADD CONSTRAINT "family_money_revisions_asset_account_id_ledger_accounts_id_fk" FOREIGN KEY ("asset_account_id") REFERENCES "public"."ledger_accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "family_money_revisions" ADD CONSTRAINT "family_money_revisions_transaction_id_canonical_transactions_id_fk" FOREIGN KEY ("transaction_id") REFERENCES "public"."canonical_transactions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "family_money_chain_idx" ON "family_money_revisions" USING btree ("entry_id","revision_no");--> statement-breakpoint
CREATE UNIQUE INDEX "family_money_idempotency_idx" ON "family_money_revisions" USING btree ("user_id","idempotency_key");--> statement-breakpoint
ALTER TABLE "budget_v3_reports" ADD CONSTRAINT "budget_v3_report_supersede_check" CHECK (("budget_v3_reports"."revision_no" = 1 AND "budget_v3_reports"."supersedes_report_id" IS NULL AND "budget_v3_reports"."supersede_reason" IS NULL)
				OR ("budget_v3_reports"."revision_no" > 1 AND "budget_v3_reports"."supersedes_report_id" IS NOT NULL AND "budget_v3_reports"."supersede_reason" IN ('RECORDS_CHANGED', 'REPORT_FORMAT_CHANGED', 'STORED_REPORT_DAMAGED') AND "budget_v3_reports"."supersede_reason" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "family_funded_consumption_revisions" ADD CONSTRAINT "family_consumption_beneficiary_name_check" CHECK ("family_funded_consumption_revisions"."beneficiary_name" IS NULL OR "family_funded_consumption_revisions"."beneficiary" = 'OTHER');--> statement-breakpoint
CREATE TRIGGER trg_family_money_append_only
BEFORE UPDATE OR DELETE ON "family_money_revisions"
FOR EACH ROW EXECUTE FUNCTION trg_fn_family_consumption_append_only();--> statement-breakpoint
-- What people repaid never exceeds the purchase, and the owner never passes on
-- more than was received. Entries that were withdrawn do not count.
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
	SELECT coalesce(sum(CASE WHEN m.kind = 'HANDOVER' THEN -m.amount ELSE m.amount END), 0) INTO v_held
	  FROM "family_money_revisions" m
	 WHERE m.user_id = NEW.user_id AND m.asset_account_id IS NOT NULL AND m.operation = 'CREATE'
	   AND m.entry_id <> NEW.entry_id
	   AND NOT EXISTS (SELECT 1 FROM "family_money_revisions" v WHERE v.entry_id = m.entry_id AND v.operation = 'VOID');
	IF NEW.operation = 'CREATE' AND NEW.asset_account_id IS NOT NULL THEN
		v_held := v_held + CASE WHEN NEW.kind = 'HANDOVER' THEN -NEW.amount ELSE NEW.amount END;
	END IF;
	IF v_held < 0 THEN
		RAISE EXCEPTION 'more family money is passed on than was received';
	END IF;
	RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER trg_family_money_chain
BEFORE INSERT ON "family_money_revisions"
FOR EACH ROW EXECUTE FUNCTION trg_fn_family_money_chain();--> statement-breakpoint
-- A purchase keeps covering what was repaid for it.
CREATE OR REPLACE FUNCTION trg_fn_family_consumption_repaid()
RETURNS TRIGGER AS $$
DECLARE
	v_repaid numeric;
BEGIN
	SELECT coalesce(sum(m.amount), 0) INTO v_repaid FROM "family_money_revisions" m
	 WHERE m.consumption_id = NEW.consumption_id AND m.operation = 'CREATE'
	   AND NOT EXISTS (SELECT 1 FROM "family_money_revisions" v WHERE v.entry_id = m.entry_id AND v.operation = 'VOID');
	IF v_repaid > 0 AND (
		NEW.operation = 'VOID' OR NEW.beneficiary <> 'OTHER' OR NEW.amount < v_repaid
	) THEN
		RAISE EXCEPTION 'a family purchase must cover what was repaid for it';
	END IF;
	RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER trg_family_consumption_repaid
BEFORE INSERT ON "family_funded_consumption_revisions"
FOR EACH ROW EXECUTE FUNCTION trg_fn_family_consumption_repaid();
