CREATE TABLE "document_comments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"organisation_id" uuid NOT NULL,
	"document_id" uuid NOT NULL,
	"parent_comment_id" uuid,
	"author_id" uuid NOT NULL,
	"body" text NOT NULL,
	"passage" jsonb,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"edited_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"resolved_at" timestamp with time zone,
	"resolved_by_id" uuid,
	CONSTRAINT "document_comments_organisation_id_document_id_id_unique" UNIQUE("organisation_id","document_id","id")
);
--> statement-breakpoint
CREATE TABLE "document_subscriptions" (
	"organisation_id" uuid,
	"document_id" uuid,
	"user_id" uuid,
	"subscribed" boolean DEFAULT true NOT NULL,
	"explicit_choice" boolean DEFAULT false NOT NULL,
	CONSTRAINT "document_subscriptions_pkey" PRIMARY KEY("organisation_id","document_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "issue_notifications" ADD COLUMN "document_id" uuid;--> statement-breakpoint
ALTER TABLE "issue_notifications" ALTER COLUMN "project_id" DROP NOT NULL;--> statement-breakpoint
CREATE INDEX "document_comments_thread_idx" ON "document_comments" ("organisation_id","document_id","parent_comment_id");--> statement-breakpoint
ALTER TABLE "document_comments" ADD CONSTRAINT "document_comments_organisation_id_organisations_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_comments" ADD CONSTRAINT "document_comments_FIKb0B7a9lo2_fkey" FOREIGN KEY ("organisation_id","document_id","parent_comment_id") REFERENCES "document_comments"("organisation_id","document_id","id");--> statement-breakpoint
ALTER TABLE "document_comments" ADD CONSTRAINT "document_comments_4Ez9RqPsZiD3_fkey" FOREIGN KEY ("organisation_id","document_id") REFERENCES "project_documents"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_comments" ADD CONSTRAINT "document_comments_krMPBwzY7Nhh_fkey" FOREIGN KEY ("organisation_id","author_id") REFERENCES "users"("organisation_id","id");--> statement-breakpoint
ALTER TABLE "document_comments" ADD CONSTRAINT "document_comments_TgBST2zy8ouK_fkey" FOREIGN KEY ("organisation_id","resolved_by_id") REFERENCES "users"("organisation_id","id");--> statement-breakpoint
ALTER TABLE "document_subscriptions" ADD CONSTRAINT "document_subscriptions_organisation_id_organisations_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_subscriptions" ADD CONSTRAINT "document_subscriptions_V8qJQBSgSRCb_fkey" FOREIGN KEY ("organisation_id","document_id") REFERENCES "project_documents"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_subscriptions" ADD CONSTRAINT "document_subscriptions_xXXE2w7XIjYF_fkey" FOREIGN KEY ("organisation_id","user_id") REFERENCES "users"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "issue_notifications" ADD CONSTRAINT "issue_notifications_7tolWQ33sZ6r_fkey" FOREIGN KEY ("organisation_id","document_id") REFERENCES "project_documents"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "issue_notifications" DROP CONSTRAINT "issue_notifications_target", ADD CONSTRAINT "issue_notifications_target" CHECK ("document_id" is not null or
          ("project_id" is not null and ("issue_id" is not null or "decision_id" is not null)));
