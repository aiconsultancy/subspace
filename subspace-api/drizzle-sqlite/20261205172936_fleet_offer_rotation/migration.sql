ALTER TABLE `issues` ADD `fleet_offer` text
  CONSTRAINT `issues_fleet_offer_json`
  CHECK ("fleet_offer" IS NULL OR (json_valid("fleet_offer") AND json_type("fleet_offer") = 'object'));
