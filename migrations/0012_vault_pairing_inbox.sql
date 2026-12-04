-- An unauthenticated request can name its intended owner, but only that
-- authenticated owner may grant access. Legacy link-only requests stay private.
ALTER TABLE vault_extensions ADD COLUMN requested_owner_id TEXT;
ALTER TABLE vault_extensions ADD COLUMN device_name TEXT NOT NULL DEFAULT 'Chrome extension';
CREATE INDEX vault_pairing_inbox ON vault_extensions(requested_owner_id,owner_id,revoked_at,expires_at);
