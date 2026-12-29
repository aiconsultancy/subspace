ALTER TABLE `decision_answer_changes` ADD `from_custom_answer` text;--> statement-breakpoint
ALTER TABLE `decision_answer_changes` ADD `to_custom_answer` text;--> statement-breakpoint
ALTER TABLE `project_decisions` ADD `custom_answer` text;
