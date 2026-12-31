DROP INDEX IF EXISTS `issue_notifications_organisation_id_user_id_created_at_id_index`;--> statement-breakpoint
DROP INDEX IF EXISTS `issue_notifications_unread_idx`;--> statement-breakpoint
CREATE INDEX `issue_notifications_inbox_order_idx` ON `issue_notifications` (`organisation_id`,`user_id`,"created_at" desc,`id`);--> statement-breakpoint
CREATE INDEX `issue_notifications_unread_order_idx` ON `issue_notifications` (`organisation_id`,`user_id`,"created_at" desc,`id`) WHERE "issue_notifications"."read_at" is null;
