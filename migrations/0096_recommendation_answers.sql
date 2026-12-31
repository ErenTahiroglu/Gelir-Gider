CREATE TABLE "budget_v3_recommendation_answers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"kind" varchar(40) NOT NULL,
	"subject_key" varchar(500) NOT NULL,
	"context_signature" varchar(64) NOT NULL,
	"period" varchar(7) NOT NULL,
	"revision_no" integer NOT NULL,
	"decision" varchar(16) NOT NULL,
	"recommendation_json" jsonb NOT NULL,
	"recommendation_fingerprint" varchar(64) NOT NULL,
	"model_version" varchar(40) NOT NULL,
	"idempotency_key" varchar(128) NOT NULL,
	"request_fingerprint" varchar(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "budget_v3_recommendation_answer_decision_check" CHECK ("budget_v3_recommendation_answers"."decision" IN ('WILL_DO', 'LATER', 'NOT_FOR_ME', 'SHOW_AGAIN'))
);
--> statement-breakpoint
ALTER TABLE "budget_v3_recommendation_answers" ADD CONSTRAINT "budget_v3_recommendation_answers_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "budget_v3_recommendation_answer_chain_idx" ON "budget_v3_recommendation_answers" USING btree ("user_id","kind","subject_key","context_signature","revision_no");--> statement-breakpoint
CREATE UNIQUE INDEX "budget_v3_recommendation_answer_key_idx" ON "budget_v3_recommendation_answers" USING btree ("user_id","idempotency_key");--> statement-breakpoint
CREATE OR REPLACE FUNCTION trg_fn_budget_v3_recommendation_answer_chain()
RETURNS TRIGGER AS $$
DECLARE
	v_last integer;
BEGIN
	PERFORM pg_advisory_xact_lock(hashtextextended('recommendation-answers:' || NEW.user_id::text, 0));
	NEW.created_at := clock_timestamp();
	SELECT max(revision_no) INTO v_last FROM budget_v3_recommendation_answers
	 WHERE user_id = NEW.user_id AND kind = NEW.kind
	   AND subject_key = NEW.subject_key
	   AND context_signature = NEW.context_signature;
	IF NEW.revision_no <> COALESCE(v_last, 0) + 1 THEN
		RAISE EXCEPTION 'budget_v3_recommendation_answers: an answer must follow the latest answer';
	END IF;
	RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER trg_budget_v3_recommendation_answers_chain
BEFORE INSERT ON "budget_v3_recommendation_answers"
FOR EACH ROW EXECUTE FUNCTION trg_fn_budget_v3_recommendation_answer_chain();--> statement-breakpoint
CREATE TRIGGER trg_budget_v3_recommendation_answers_append_only
BEFORE UPDATE OR DELETE ON "budget_v3_recommendation_answers"
FOR EACH ROW EXECUTE FUNCTION trg_fn_budget_v3_report_append_only();
