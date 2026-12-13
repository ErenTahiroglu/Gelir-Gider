CREATE TABLE "credit_card_installment_revisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"purchase_event_id" uuid NOT NULL,
	"revision_no" integer NOT NULL,
	"purchase_revision_id" uuid NOT NULL,
	"purchase_amount" numeric(18, 2) NOT NULL,
	"purchase_date" date NOT NULL,
	"rows" jsonb NOT NULL,
	"idempotency_key" varchar(128) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cc_installment_rev_check" CHECK ("credit_card_installment_revisions"."revision_no" >= 1),
	CONSTRAINT "cc_installment_rows_check" CHECK (jsonb_typeof("credit_card_installment_revisions"."rows") = 'array')
);
--> statement-breakpoint
ALTER TABLE "credit_card_installment_revisions" ADD CONSTRAINT "credit_card_installment_revisions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_card_installment_revisions" ADD CONSTRAINT "credit_card_installment_revisions_purchase_event_id_credit_card_liability_events_id_fk" FOREIGN KEY ("purchase_event_id") REFERENCES "public"."credit_card_liability_events"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_card_installment_revisions" ADD CONSTRAINT "credit_card_installment_revisions_purchase_revision_id_credit_card_liability_event_revisions_id_fk" FOREIGN KEY ("purchase_revision_id") REFERENCES "public"."credit_card_liability_event_revisions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "cc_installment_chain_idx" ON "credit_card_installment_revisions" USING btree ("purchase_event_id","revision_no");--> statement-breakpoint
CREATE UNIQUE INDEX "cc_installment_idempotency_idx" ON "credit_card_installment_revisions" USING btree ("user_id","idempotency_key");--> statement-breakpoint
CREATE OR REPLACE FUNCTION trg_fn_installment_append_only()
RETURNS TRIGGER AS $$
BEGIN
	RAISE EXCEPTION 'table % is append-only: UPDATE and DELETE operations are forbidden', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER trg_installment_append_only
BEFORE UPDATE OR DELETE ON "credit_card_installment_revisions"
FOR EACH ROW EXECUTE FUNCTION trg_fn_installment_append_only();--> statement-breakpoint
-- A schedule names a purchase of its own user, checked against a revision of
-- that purchase, and grows one revision at a time.
CREATE OR REPLACE FUNCTION trg_fn_installment_chain()
RETURNS TRIGGER AS $$
BEGIN
	IF NOT EXISTS (
		SELECT 1 FROM "credit_card_liability_events" e
		  JOIN "credit_card_liability_event_revisions" r ON r.event_id = e.id
		 WHERE e.id = NEW.purchase_event_id AND e.user_id = NEW.user_id
		   AND e.event_type = 'PURCHASE' AND r.id = NEW.purchase_revision_id
	) THEN
		RAISE EXCEPTION 'installment purchase does not belong to the user';
	END IF;
	IF NEW.revision_no <> 1 + COALESCE((
		SELECT MAX(revision_no) FROM "credit_card_installment_revisions"
		 WHERE purchase_event_id = NEW.purchase_event_id
	), 0) THEN
		RAISE EXCEPTION 'installment revision number is out of order';
	END IF;
	RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER trg_installment_chain
BEFORE INSERT ON "credit_card_installment_revisions"
FOR EACH ROW EXECUTE FUNCTION trg_fn_installment_chain();
