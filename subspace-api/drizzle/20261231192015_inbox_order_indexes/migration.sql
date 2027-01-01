DROP INDEX "issue_notifications_organisation_id_user_id_created_at_id_index";--> statement-breakpoint
DROP INDEX "issue_notifications_unread_idx";--> statement-breakpoint
CREATE INDEX "issue_notifications_inbox_order_idx" ON "issue_notifications" ("organisation_id","user_id",(date_trunc('milliseconds', "created_at" at time zone 'UTC') at time zone 'UTC') desc,"id");--> statement-breakpoint
CREATE INDEX "issue_notifications_unread_order_idx" ON "issue_notifications" ("organisation_id","user_id",(date_trunc('milliseconds', "created_at" at time zone 'UTC') at time zone 'UTC') desc,"id") WHERE "read_at" is null;
