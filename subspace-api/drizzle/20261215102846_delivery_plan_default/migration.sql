-- Only seed at organisation creation or upgrade. Respect later renames and retirements.
CREATE FUNCTION seed_delivery_plan_type() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO public.project_document_types (organisation_id, name)
  VALUES (NEW.id, 'Delivery Plan');
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER organisation_delivery_plan_type
AFTER INSERT ON organisations FOR EACH ROW EXECUTE FUNCTION seed_delivery_plan_type();
--> statement-breakpoint
INSERT INTO project_document_types (organisation_id, name)
SELECT id, 'Delivery Plan' FROM organisations
ON CONFLICT (organisation_id, lower(name)) DO NOTHING;
