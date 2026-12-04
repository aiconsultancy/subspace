ALTER TABLE "project_decisions" ADD COLUMN "assignee_id" uuid;--> statement-breakpoint
ALTER TABLE "project_decisions" ADD COLUMN "primary_issue_id" uuid;--> statement-breakpoint
ALTER TABLE "project_decisions" ADD COLUMN "human_response_required" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "project_decisions" ADD COLUMN "withdrawal_reason" text;--> statement-breakpoint
ALTER TABLE "project_decisions" ADD COLUMN "withdrawn_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "project_decisions" ADD COLUMN "withdrawn_by_user_id" uuid;--> statement-breakpoint
ALTER TABLE "project_decisions" ADD CONSTRAINT "project_decisions_Ok4ZsSmvdZbM_fkey" FOREIGN KEY ("organisation_id","assignee_id") REFERENCES "users"("organisation_id","id");--> statement-breakpoint
ALTER TABLE "project_decisions" ADD CONSTRAINT "project_decisions_CefCIoHDPw1T_fkey" FOREIGN KEY ("organisation_id","primary_issue_id") REFERENCES "issues"("organisation_id","id");--> statement-breakpoint
ALTER TABLE "project_decisions" ADD CONSTRAINT "project_decisions_4TuoIwyUn7K3_fkey" FOREIGN KEY ("organisation_id","withdrawn_by_user_id") REFERENCES "users"("organisation_id","id");
--> statement-breakpoint
UPDATE "project_decisions"
SET "human_response_required" = true
WHERE "status" = 'proposed'
  AND "choices" IS NULL
  AND EXISTS (
    SELECT 1
    FROM "users"
    WHERE "users"."organisation_id" = "project_decisions"."organisation_id"
      AND "users"."id" = "project_decisions"."recorded_by_id"
      AND "users"."agent_rank" IS NOT NULL
  );
