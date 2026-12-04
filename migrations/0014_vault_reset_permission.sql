-- Allow the 'reset' operation in per-website and all-websites grants without
-- altering existing connections (existing grants do not acquire reset access).
CREATE TABLE vault_permissions_next (
  connection_id TEXT NOT NULL REFERENCES vault_connections(id),
  service_id TEXT NOT NULL REFERENCES vault_services(id),
  operation TEXT NOT NULL CHECK(operation IN('create','fill','rotate','reset','delete')),
  PRIMARY KEY(connection_id,service_id,operation)
);
INSERT INTO vault_permissions_next(connection_id,service_id,operation)
  SELECT connection_id,service_id,operation FROM vault_permissions;
DROP TABLE vault_permissions;
ALTER TABLE vault_permissions_next RENAME TO vault_permissions;

CREATE TABLE vault_all_websites_permissions_next (
  connection_id TEXT NOT NULL REFERENCES vault_connections(id),
  operation TEXT NOT NULL CHECK(operation IN('create','fill','rotate','reset','delete')),
  PRIMARY KEY(connection_id,operation)
);
INSERT INTO vault_all_websites_permissions_next(connection_id,operation)
  SELECT connection_id,operation FROM vault_all_websites_permissions;
DROP TABLE vault_all_websites_permissions;
ALTER TABLE vault_all_websites_permissions_next RENAME TO vault_all_websites_permissions;
