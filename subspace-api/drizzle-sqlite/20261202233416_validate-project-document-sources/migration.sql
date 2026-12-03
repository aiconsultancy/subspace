-- Custom SQL migration file, put your code below! --
-- PostgreSQL's UUID array checks each element. SQLite CHECK constraints cannot query json_each.
CREATE TRIGGER project_documents_source_project_ids_uuid
AFTER INSERT ON project_documents
WHEN EXISTS (
  SELECT 1 FROM json_each(NEW.source_project_ids)
  WHERE type <> 'text'
    OR length(CAST(value AS BLOB)) <> 36
    OR substr(value, 9, 1) <> '-' OR substr(value, 14, 1) <> '-'
    OR substr(value, 19, 1) <> '-' OR substr(value, 24, 1) <> '-'
    OR length(replace(value, '-', '')) <> 32
    OR replace(value, '-', '') GLOB '*[^0-9a-f]*'
)
BEGIN
  SELECT raise(ABORT, 'project_documents_source_project_ids_uuid');
END;
--> statement-breakpoint
CREATE TRIGGER project_documents_source_project_ids_uuid_update
AFTER UPDATE OF source_project_ids ON project_documents
WHEN EXISTS (
  SELECT 1 FROM json_each(NEW.source_project_ids)
  WHERE type <> 'text'
    OR length(CAST(value AS BLOB)) <> 36
    OR substr(value, 9, 1) <> '-' OR substr(value, 14, 1) <> '-'
    OR substr(value, 19, 1) <> '-' OR substr(value, 24, 1) <> '-'
    OR length(replace(value, '-', '')) <> 32
    OR replace(value, '-', '') GLOB '*[^0-9a-f]*'
)
BEGIN
  SELECT raise(ABORT, 'project_documents_source_project_ids_uuid');
END;
