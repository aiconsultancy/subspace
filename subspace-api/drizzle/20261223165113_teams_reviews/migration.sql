CREATE TABLE "teams_review_receipts" (
	"organisation_id" uuid,
	"receipt_key" text,
	"decision_id" uuid NOT NULL,
	"digest" text NOT NULL,
	"request_message_id" text,
	"reply_message_id" text,
	CONSTRAINT "teams_review_receipts_pkey" PRIMARY KEY("organisation_id","receipt_key")
);
--> statement-breakpoint
ALTER TABLE "teams_review_receipts" ADD CONSTRAINT "teams_review_receipts_organisation_id_organisations_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;
