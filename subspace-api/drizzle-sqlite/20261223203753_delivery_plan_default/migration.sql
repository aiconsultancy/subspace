CREATE TRIGGER organisation_delivery_plan_type
AFTER INSERT ON organisations FOR EACH ROW
BEGIN
  INSERT INTO project_document_types (organisation_id, name, name_key)
  VALUES (NEW.id, 'Delivery Plan', 'delivery plan');
END;
--> statement-breakpoint
INSERT INTO project_document_types (organisation_id, name, name_key)
SELECT id, 'Delivery Plan', 'delivery plan' FROM organisations WHERE true
ON CONFLICT (organisation_id, name_key) DO NOTHING;
