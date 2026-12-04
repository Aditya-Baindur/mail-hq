-- Schema for the Agent Vault handlers that live in this repository.
-- Production migrations 0010–0012 were never committed, so this worker did not
-- previously contain the create/rotate implementation. These tables are what
-- the handlers in worker/src/vault read and write.
-- CREATE TABLE IF NOT EXISTS does not change an older table that already exists
-- with different columns. Compare this file with the live D1 schema before deploy.
-- vault_password_policies (migration 0013) still stores the generator policy.
-- vault_services.password_length remains the legacy 20–64 length.

CREATE TABLE IF NOT EXISTS vault_services (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  label TEXT NOT NULL,
  password_length INTEGER NOT NULL DEFAULT 32 CHECK (password_length BETWEEN 20 AND 64),
  blocked INTEGER NOT NULL DEFAULT 0 CHECK (blocked IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (owner_id, origin)
);

CREATE TABLE IF NOT EXISTS vault_accounts (
  id TEXT PRIMARY KEY,
  service_id TEXT NOT NULL REFERENCES vault_services(id),
  owner_id TEXT NOT NULL,
  label TEXT NOT NULL,
  username TEXT NOT NULL,
  email TEXT,
  ciphertext TEXT NOT NULL,
  pending_ciphertext TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS vault_accounts_owner ON vault_accounts(owner_id, service_id);

CREATE TABLE IF NOT EXISTS vault_connections (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  name TEXT NOT NULL,
  scopes TEXT NOT NULL,
  all_websites INTEGER NOT NULL DEFAULT 0 CHECK (all_websites IN (0, 1)),
  grant_id TEXT,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  last_used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS vault_connections_owner ON vault_connections(owner_id, created_at);

CREATE TABLE IF NOT EXISTS vault_connection_services (
  connection_id TEXT NOT NULL REFERENCES vault_connections(id),
  service_id TEXT NOT NULL REFERENCES vault_services(id),
  PRIMARY KEY (connection_id, service_id)
);

CREATE TABLE IF NOT EXISTS vault_actions (
  connection_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  action_hash TEXT NOT NULL,
  result TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (connection_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS vault_approvals (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  account_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('rotate', 'delete')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'done')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (connection_id, idempotency_key, kind)
);

CREATE TABLE IF NOT EXISTS vault_fill_requests (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('login', 'signup')),
  consumed INTEGER NOT NULL DEFAULT 0 CHECK (consumed IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS vault_pairings (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  device_name TEXT NOT NULL,
  public_jwk TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'revoked')),
  all_websites INTEGER NOT NULL DEFAULT 0 CHECK (all_websites IN (0, 1)),
  expires_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS vault_pairings_owner ON vault_pairings(owner_id, created_at);

CREATE TABLE IF NOT EXISTS vault_pairing_services (
  pairing_id TEXT NOT NULL REFERENCES vault_pairings(id),
  service_id TEXT NOT NULL REFERENCES vault_services(id),
  PRIMARY KEY (pairing_id, service_id)
);

CREATE TABLE IF NOT EXISTS vault_extension_nonces (
  pairing_id TEXT NOT NULL,
  nonce TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (pairing_id, nonce)
);
