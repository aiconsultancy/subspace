CREATE TABLE "decision_answer_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"organisation_id" uuid NOT NULL,
	"decision_id" uuid NOT NULL,
	"from_status" text NOT NULL,
	"from_option_id" text,
	"from_option_label" text,
	"from_answer_notes" text,
	"to_status" text NOT NULL,
	"to_option_id" text,
	"to_option_label" text,
	"to_answer_notes" text,
	"decision_version" integer NOT NULL,
	"reason" text NOT NULL,
	"changed_by_user_id" uuid NOT NULL,
	"changed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "decision_answer_changes_version" UNIQUE("organisation_id","decision_id","decision_version"),
	CONSTRAINT "decision_answer_changes_from_status" CHECK ("from_status" IN ('accepted', 'rejected')),
	CONSTRAINT "decision_answer_changes_to_status" CHECK ("to_status" IN ('proposed', 'accepted', 'rejected'))
);
--> statement-breakpoint
CREATE TABLE "decision_comments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"organisation_id" uuid NOT NULL,
	"decision_id" uuid NOT NULL,
	"parent_comment_id" uuid,
	"author_user_id" uuid NOT NULL,
	"body" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"edited_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "decision_comments_organisation_id_decision_id_id_unique" UNIQUE("organisation_id","decision_id","id")
);
--> statement-breakpoint
CREATE INDEX "decision_comments_page" ON "decision_comments" ("organisation_id","decision_id","parent_comment_id","created_at","id");--> statement-breakpoint
ALTER TABLE "decision_answer_changes" ADD CONSTRAINT "decision_answer_changes_organisation_id_organisations_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "decision_answer_changes" ADD CONSTRAINT "decision_answer_changes_kKh0EOpwdRAo_fkey" FOREIGN KEY ("organisation_id","decision_id") REFERENCES "project_decisions"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "decision_answer_changes" ADD CONSTRAINT "decision_answer_changes_46WhgXbFohn5_fkey" FOREIGN KEY ("organisation_id","changed_by_user_id") REFERENCES "users"("organisation_id","id");--> statement-breakpoint
ALTER TABLE "decision_comments" ADD CONSTRAINT "decision_comments_organisation_id_organisations_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "decision_comments" ADD CONSTRAINT "decision_comments_kVoiCCmtutuO_fkey" FOREIGN KEY ("organisation_id","decision_id","parent_comment_id") REFERENCES "decision_comments"("organisation_id","decision_id","id");--> statement-breakpoint
ALTER TABLE "decision_comments" ADD CONSTRAINT "decision_comments_P66Zpit1i2SK_fkey" FOREIGN KEY ("organisation_id","decision_id") REFERENCES "project_decisions"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "decision_comments" ADD CONSTRAINT "decision_comments_EnrFzXFyoUJO_fkey" FOREIGN KEY ("organisation_id","author_user_id") REFERENCES "users"("organisation_id","id");
