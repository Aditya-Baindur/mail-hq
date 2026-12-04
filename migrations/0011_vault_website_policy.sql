-- Explicit, per-operation broad grants. Existing connections gain no access.
CREATE TABLE vault_all_websites_permissions (
 connection_id TEXT NOT NULL REFERENCES vault_connections(id),
 operation TEXT NOT NULL CHECK(operation IN('create','fill','rotate','delete')),
 PRIMARY KEY(connection_id,operation)
);
CREATE TABLE vault_blocked_domains (
 owner_id TEXT NOT NULL REFERENCES users(id), domain TEXT NOT NULL,
 PRIMARY KEY(owner_id,domain)
);
ALTER TABLE vault_extensions ADD COLUMN all_websites INTEGER NOT NULL DEFAULT 0 CHECK(all_websites IN(0,1));
