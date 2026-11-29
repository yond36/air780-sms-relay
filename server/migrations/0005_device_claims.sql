-- Unapproved handshakes are not devices and never own a command/WSS session.
-- Keep only the token digest; the operator confirms the device's pairing code.
CREATE TABLE device_claims (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL CHECK (length(device_id) = 48 AND device_id GLOB 'auto~*'),
  identity_type TEXT NOT NULL CHECK (identity_type IN ('imei', 'sn')),
  identity_value TEXT NOT NULL CHECK (length(identity_value) BETWEEN 3 AND 64),
  token_hash TEXT NOT NULL CHECK (length(token_hash) = 43 AND token_hash NOT GLOB '*[^A-Za-z0-9_-]*'),
  pairing_code TEXT NOT NULL CHECK (length(pairing_code) = 8 AND pairing_code NOT GLOB '*[^0-9]*'),
  purpose TEXT NOT NULL CHECK (purpose IN ('initial', 'restore', 'rebind')),
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'approved', 'rejected', 'expired')),
  generation INTEGER NOT NULL DEFAULT 1 CHECK (generation >= 1),
  expected_credential_version INTEGER NOT NULL CHECK (expected_credential_version >= 0),
  -- NULL means that no registry row existed, not a deleted registry row.
  expected_deleted INTEGER CHECK (expected_deleted IS NULL OR expected_deleted IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  decided_at TEXT,
  approval_nonce TEXT,
  approved_credential_version INTEGER,
  CHECK ((purpose = 'initial' AND expected_deleted IS NULL AND expected_credential_version = 0)
    OR (purpose = 'restore' AND expected_deleted IS 1)
    OR (purpose = 'rebind' AND expected_deleted IS 0)),
  CHECK ((state = 'approved' AND approval_nonce IS NOT NULL AND approved_credential_version IS NOT NULL
      AND approved_credential_version = expected_credential_version + 1)
    OR (state <> 'approved' AND approval_nonce IS NULL AND approved_credential_version IS NULL))
) WITHOUT ROWID;

-- A new authoritative generation (e.g. a later deletion) gets a distinct
-- restore claim, even for the same token. Retries within a generation do not.
CREATE UNIQUE INDEX device_claims_credential_snapshot ON device_claims
  (device_id, token_hash, expected_credential_version, COALESCE(expected_deleted, -1));
CREATE INDEX device_claims_state_expiry ON device_claims (state, expires_at, id);
CREATE INDEX device_claims_device_state ON device_claims (device_id, state, expires_at);
CREATE INDEX device_claims_created ON device_claims (created_at DESC, id DESC);
