CREATE INDEX `issue_notifications_unread_idx` ON `issue_notifications` (`organisation_id`,`user_id`,`created_at`,`id`) WHERE "issue_notifications"."read_at" is null;
