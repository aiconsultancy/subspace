CREATE TABLE "project_chat_admissions" (
	"organisation_id" uuid,
	"id" uuid,
	"event_key" text NOT NULL,
	"request_digest" text NOT NULL,
	"receipt" text,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "project_chat_admissions_pkey" PRIMARY KEY("organisation_id","id")
);
--> statement-breakpoint
CREATE TABLE "project_chat_challenges" (
	"organisation_id" uuid,
	"user_id" uuid,
	"workspace" text NOT NULL,
	"digest" text NOT NULL,
	"expires_at" bigint NOT NULL,
	CONSTRAINT "project_chat_challenges_pkey" PRIMARY KEY("organisation_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "project_chat_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"organisation_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"platform" text NOT NULL,
	"tenant_id" text NOT NULL,
	"actor_id" text NOT NULL,
	CONSTRAINT "project_chat_links_actor" UNIQUE("organisation_id","platform","tenant_id","actor_id"),
	CONSTRAINT "project_chat_links_user" UNIQUE("organisation_id","platform","tenant_id","user_id"),
	CONSTRAINT "project_chat_links_platform" CHECK ("platform" in ('slack','teams'))
);
--> statement-breakpoint
CREATE TABLE "project_chat_questions" (
	"organisation_id" uuid,
	"id" uuid,
	"route_id" uuid NOT NULL,
	"generation" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"operator_id" uuid NOT NULL,
	"officer_id" uuid NOT NULL,
	"recipient_id" uuid NOT NULL,
	"actor_id" text NOT NULL,
	"binding_id" text NOT NULL,
	"topic" text,
	"text" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"claim_id" text,
	"delivery_checked" boolean DEFAULT false NOT NULL,
	"message_id" text,
	"admission_id" uuid,
	"answer" text,
	CONSTRAINT "project_chat_questions_pkey" PRIMARY KEY("organisation_id","id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "chat_admissions_event" ON "project_chat_admissions" ("organisation_id","event_key");--> statement-breakpoint
CREATE INDEX "chat_admissions_expiry" ON "project_chat_admissions" ("organisation_id","expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "project_chat_questions_message" ON "project_chat_questions" ("organisation_id","route_id","generation","message_id");--> statement-breakpoint
ALTER TABLE "project_chat_admissions" ADD CONSTRAINT "project_chat_admissions_organisation_id_organisations_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_chat_challenges" ADD CONSTRAINT "project_chat_challenges_organisation_id_organisations_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_chat_challenges" ADD CONSTRAINT "project_chat_challenges_J1pPX40AKHJg_fkey" FOREIGN KEY ("organisation_id","user_id") REFERENCES "users"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_chat_links" ADD CONSTRAINT "project_chat_links_organisation_id_organisations_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_chat_links" ADD CONSTRAINT "project_chat_links_FzhxIYJGvt8t_fkey" FOREIGN KEY ("organisation_id","user_id") REFERENCES "users"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_chat_questions" ADD CONSTRAINT "project_chat_questions_organisation_id_organisations_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_chat_questions" ADD CONSTRAINT "project_chat_questions_2zxUlv9DLdo3_fkey" FOREIGN KEY ("organisation_id","project_id") REFERENCES "projects"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_chat_questions" ADD CONSTRAINT "project_chat_questions_xGajEvGuifJO_fkey" FOREIGN KEY ("organisation_id","operator_id") REFERENCES "users"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_chat_questions" ADD CONSTRAINT "project_chat_questions_Zv3NIQC2KTnE_fkey" FOREIGN KEY ("organisation_id","officer_id") REFERENCES "users"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_chat_questions" ADD CONSTRAINT "project_chat_questions_rsIfugIyvaC7_fkey" FOREIGN KEY ("organisation_id","recipient_id") REFERENCES "users"("organisation_id","id") ON DELETE CASCADE;
