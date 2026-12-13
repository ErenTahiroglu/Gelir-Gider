CREATE TABLE "history_batch_withdrawals" (
	"batch_id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"replaced_by_batch_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "history_withdrawal_self_check" CHECK ("history_batch_withdrawals"."replaced_by_batch_id" IS DISTINCT FROM "history_batch_withdrawals"."batch_id")
);
--> statement-breakpoint
CREATE TABLE "history_batches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"identity_hash" varchar(64) NOT NULL,
	"parser_type" varchar(64) NOT NULL,
	"parser_version" varchar(32) NOT NULL,
	"currency" varchar(3) NOT NULL,
	"file_name" varchar(255),
	"coverage_start" date NOT NULL,
	"coverage_end" date NOT NULL,
	"row_count" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "history_batches_coverage_check" CHECK ("history_batches"."coverage_end" >= "history_batches"."coverage_start"),
	CONSTRAINT "history_batches_currency_check" CHECK ("history_batches"."currency" = 'TRY'),
	CONSTRAINT "history_batches_identity_check" CHECK ("history_batches"."identity_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "history_cutovers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"revision_no" integer NOT NULL,
	"cutover_date" date NOT NULL,
	"idempotency_key" varchar(128) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "history_cutover_rev_check" CHECK ("history_cutovers"."revision_no" >= 1)
);
--> statement-breakpoint
CREATE TABLE "history_row_revisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"row_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"batch_id" uuid NOT NULL,
	"row_no" integer NOT NULL,
	"revision_no" integer NOT NULL,
	"operation" varchar(10) NOT NULL,
	"occurred_on" date NOT NULL,
	"direction" varchar(8) NOT NULL,
	"amount" numeric(18, 2) NOT NULL,
	"description" varchar(200) NOT NULL,
	"category" varchar(64),
	"idempotency_key" varchar(128),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "history_row_operation_check" CHECK ("history_row_revisions"."operation" IN ('STAGE', 'CORRECT', 'EXCLUDE')),
	CONSTRAINT "history_row_direction_check" CHECK ("history_row_revisions"."direction" IN ('OUTFLOW', 'INFLOW', 'TRANSFER')),
	CONSTRAINT "history_row_amount_check" CHECK ("history_row_revisions"."amount" > 0)
);
--> statement-breakpoint
ALTER TABLE "history_batch_withdrawals" ADD CONSTRAINT "history_batch_withdrawals_batch_id_history_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."history_batches"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "history_batch_withdrawals" ADD CONSTRAINT "history_batch_withdrawals_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "history_batch_withdrawals" ADD CONSTRAINT "history_batch_withdrawals_replaced_by_batch_id_history_batches_id_fk" FOREIGN KEY ("replaced_by_batch_id") REFERENCES "public"."history_batches"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "history_batches" ADD CONSTRAINT "history_batches_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "history_batches" ADD CONSTRAINT "history_batches_account_id_ledger_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."ledger_accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "history_cutovers" ADD CONSTRAINT "history_cutovers_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "history_cutovers" ADD CONSTRAINT "history_cutovers_account_id_ledger_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."ledger_accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "history_row_revisions" ADD CONSTRAINT "history_row_revisions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "history_row_revisions" ADD CONSTRAINT "history_row_revisions_batch_id_history_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."history_batches"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "history_batches_user_identity_idx" ON "history_batches" USING btree ("user_id","identity_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "history_cutover_chain_idx" ON "history_cutovers" USING btree ("account_id","revision_no");--> statement-breakpoint
CREATE UNIQUE INDEX "history_cutover_idempotency_idx" ON "history_cutovers" USING btree ("user_id","idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "history_row_chain_idx" ON "history_row_revisions" USING btree ("row_id","revision_no");--> statement-breakpoint
CREATE UNIQUE INDEX "history_row_idempotency_idx" ON "history_row_revisions" USING btree ("user_id","idempotency_key") WHERE "history_row_revisions"."idempotency_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "history_row_batch_idx" ON "history_row_revisions" USING btree ("batch_id","row_no");--> statement-breakpoint
CREATE OR REPLACE FUNCTION trg_fn_history_append_only()
RETURNS TRIGGER AS $$
BEGIN
	RAISE EXCEPTION 'table % is immutable: UPDATE and DELETE operations are forbidden', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER trg_history_batches_append_only
BEFORE UPDATE OR DELETE ON "history_batches"
FOR EACH ROW EXECUTE FUNCTION trg_fn_history_append_only();--> statement-breakpoint
CREATE TRIGGER trg_history_rows_append_only
BEFORE UPDATE OR DELETE ON "history_row_revisions"
FOR EACH ROW EXECUTE FUNCTION trg_fn_history_append_only();--> statement-breakpoint
CREATE TRIGGER trg_history_withdrawals_append_only
BEFORE UPDATE OR DELETE ON "history_batch_withdrawals"
FOR EACH ROW EXECUTE FUNCTION trg_fn_history_append_only();--> statement-breakpoint
CREATE TRIGGER trg_history_cutovers_append_only
BEFORE UPDATE OR DELETE ON "history_cutovers"
FOR EACH ROW EXECUTE FUNCTION trg_fn_history_append_only();--> statement-breakpoint
-- A list and a cut-over name an account of their own user.
CREATE OR REPLACE FUNCTION trg_fn_history_account_owner()
RETURNS TRIGGER AS $$
BEGIN
	IF NOT EXISTS (
		SELECT 1 FROM "ledger_accounts"
		 WHERE id = NEW.account_id AND user_id = NEW.user_id
	) THEN
		RAISE EXCEPTION 'history account does not belong to the user';
	END IF;
	RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER trg_history_batches_owner
BEFORE INSERT ON "history_batches"
FOR EACH ROW EXECUTE FUNCTION trg_fn_history_account_owner();--> statement-breakpoint
CREATE TRIGGER trg_history_cutovers_owner
BEFORE INSERT ON "history_cutovers"
FOR EACH ROW EXECUTE FUNCTION trg_fn_history_account_owner();--> statement-breakpoint
-- A row starts with STAGE at 1, grows one revision at a time and keeps its
-- owner, list and position.
CREATE OR REPLACE FUNCTION trg_fn_history_row_chain()
RETURNS TRIGGER AS $$
DECLARE
	v_previous "history_row_revisions"%ROWTYPE;
BEGIN
	IF NOT EXISTS (
		SELECT 1 FROM "history_batches"
		 WHERE id = NEW.batch_id AND user_id = NEW.user_id
	) THEN
		RAISE EXCEPTION 'history list does not belong to the user';
	END IF;
	SELECT * INTO v_previous FROM "history_row_revisions"
	 WHERE row_id = NEW.row_id
	 ORDER BY revision_no DESC LIMIT 1;
	IF NOT FOUND THEN
		IF NEW.revision_no <> 1 OR NEW.operation <> 'STAGE' THEN
			RAISE EXCEPTION 'history row chain must start with STAGE revision 1';
		END IF;
	ELSIF NEW.operation = 'STAGE'
		OR NEW.revision_no <> v_previous.revision_no + 1
		OR NEW.user_id <> v_previous.user_id
		OR NEW.batch_id <> v_previous.batch_id
		OR NEW.row_no <> v_previous.row_no THEN
		RAISE EXCEPTION 'invalid history row revision % after %', NEW.revision_no, v_previous.revision_no;
	END IF;
	RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER trg_history_rows_chain
BEFORE INSERT ON "history_row_revisions"
FOR EACH ROW EXECUTE FUNCTION trg_fn_history_row_chain();--> statement-breakpoint
CREATE OR REPLACE FUNCTION trg_fn_history_withdrawal()
RETURNS TRIGGER AS $$
BEGIN
	IF NOT EXISTS (
		SELECT 1 FROM "history_batches"
		 WHERE id = NEW.batch_id AND user_id = NEW.user_id
	) THEN
		RAISE EXCEPTION 'history list does not belong to the user';
	END IF;
	IF NEW.replaced_by_batch_id IS NOT NULL AND (
		NOT EXISTS (
			SELECT 1 FROM "history_batches"
			 WHERE id = NEW.replaced_by_batch_id AND user_id = NEW.user_id
		)
		OR EXISTS (
			SELECT 1 FROM "history_batch_withdrawals"
			 WHERE batch_id = NEW.replaced_by_batch_id
		)
	) THEN
		RAISE EXCEPTION 'a history list is replaced only by an active list of the same user';
	END IF;
	RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER trg_history_withdrawals_guard
BEFORE INSERT ON "history_batch_withdrawals"
FOR EACH ROW EXECUTE FUNCTION trg_fn_history_withdrawal();
