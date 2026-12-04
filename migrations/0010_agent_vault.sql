-- Vault data and permissions are independent of every mailbox/email grant.
CREATE TABLE vault_services (
 id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id), service_key TEXT NOT NULL, origin TEXT NOT NULL,
 enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN(0,1)),
 password_length INTEGER NOT NULL DEFAULT 32 CHECK(password_length BETWEEN 20 AND 64),
 UNIQUE(owner_id,service_key)
);
CREATE TABLE vault_connections (
 id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id), user_id TEXT NOT NULL,
 client_id TEXT NOT NULL, name TEXT NOT NULL, scopes TEXT NOT NULL, grant_id TEXT,
 created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 expires_at TEXT NOT NULL, revoked_at TEXT
);
CREATE TABLE vault_permissions (
 connection_id TEXT NOT NULL REFERENCES vault_connections(id), service_id TEXT NOT NULL REFERENCES vault_services(id),
 operation TEXT NOT NULL CHECK(operation IN('create','fill','rotate','delete')),
 PRIMARY KEY(connection_id,service_id,operation)
);
CREATE TABLE vault_accounts (
 id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(id), service_id TEXT NOT NULL REFERENCES vault_services(id),
 label TEXT NOT NULL, ciphertext TEXT, pending_ciphertext TEXT, version INTEGER NOT NULL DEFAULT 1,
 state TEXT NOT NULL DEFAULT 'stored' CHECK(state IN('stored','rotation_pending','deleted')),
 lock_id TEXT, last_used_at TEXT, created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX vault_accounts_owner ON vault_accounts(owner_id,service_id);
CREATE TABLE vault_requests (
 id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, connection_id TEXT NOT NULL, service_id TEXT NOT NULL,
 account_id TEXT NOT NULL, operation TEXT NOT NULL, idempotency_key TEXT NOT NULL, action_hash TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'pending', approval TEXT NOT NULL DEFAULT 'none', expires_at TEXT,
 result TEXT, created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 UNIQUE(connection_id,idempotency_key)
);
CREATE TABLE vault_events (
 id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, actor TEXT NOT NULL, service_id TEXT, account_id TEXT,
 operation TEXT NOT NULL, outcome TEXT NOT NULL, approval_required INTEGER NOT NULL DEFAULT 0,
 created_at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX vault_events_owner ON vault_events(owner_id,created_at);
CREATE TABLE vault_reveals (
 id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, account_id TEXT NOT NULL, session_hash TEXT NOT NULL, expires_at TEXT NOT NULL
);

CREATE TABLE vault_extensions (
 id TEXT PRIMARY KEY, owner_id TEXT REFERENCES users(id), extension_id TEXT NOT NULL, public_key TEXT NOT NULL,
 fingerprint TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT
);
CREATE TABLE vault_extension_services (
 extension_id TEXT NOT NULL REFERENCES vault_extensions(id), service_id TEXT NOT NULL REFERENCES vault_services(id),
 PRIMARY KEY(extension_id,service_id)
);
CREATE TABLE vault_extension_nonces (id TEXT PRIMARY KEY,expires_at TEXT NOT NULL);
CREATE TABLE vault_fill_requests (
 id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, connection_id TEXT NOT NULL REFERENCES vault_connections(id),
 account_id TEXT NOT NULL REFERENCES vault_accounts(id), origin TEXT NOT NULL, mode TEXT NOT NULL,
 expires_at TEXT NOT NULL, consumed_at TEXT
);
