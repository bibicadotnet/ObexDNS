-- Migration 0071: Remove leftover E2EE schema, drop redundant indexes and add two covering ones.
--
-- Part 1: E2EE feature was removed from the codebase; nothing in src/, web/, test/ or scripts/
-- references these objects any more.
-- Order matters: logs.kem_key_id is a FK to kem_keys and is indexed, so the index and the
-- logs columns go first, then the tables.

DROP INDEX IF EXISTS idx_logs_kem_key_id;
ALTER TABLE logs DROP COLUMN kem_key_id;
ALTER TABLE logs DROP COLUMN encrypt_version;
ALTER TABLE logs DROP COLUMN encrypted_payload;

DROP TABLE IF EXISTS user_passkey_wrapped_keys;
DROP TABLE IF EXISTS user_recovery_wrapped_keys;
DROP TABLE IF EXISTS user_log_keys;
DROP TABLE IF EXISTS kem_keys;

-- Part 2: Every dropped index below duplicates an existing one (identical columns/collation, or a
-- leading prefix of another index / PRIMARY KEY / UNIQUE constraint). Write cost drops on each
-- insert/update.

-- Duplicates of UNIQUE constraints already declared on the table
DROP INDEX IF EXISTS idx_users_username;        -- users.username UNIQUE COLLATE NOCASE
DROP INDEX IF EXISTS idx_access_points_token;   -- access_points.token UNIQUE
DROP INDEX IF EXISTS idx_passkeys_credential;   -- passkeys.credential_id UNIQUE

-- Prefix of the PRIMARY KEY (list_id, chunk_index)
DROP INDEX IF EXISTS idx_list_blooms_list;

-- Prefix of UNIQUE(profile_id, url), and identical to each other
DROP INDEX IF EXISTS idx_lists_profile;
DROP INDEX IF EXISTS idx_lists_profile_id;

-- Identical to idx_profiles_list_updated
DROP INDEX IF EXISTS idx_profiles_list_updated_at;

-- getSessionsByUser: WHERE user_id = ? AND expires_at > ? ORDER BY expires_at DESC (no temp b-tree)
DROP INDEX IF EXISTS idx_sessions_user;
CREATE INDEX IF NOT EXISTS idx_sessions_user_expires ON sessions(user_id, expires_at);

-- getRuleByPattern / getRuleByPatternExcludeId: WHERE profile_id = ? AND pattern = ?
DROP INDEX IF EXISTS idx_rules_profile;
CREATE INDEX IF NOT EXISTS idx_rules_profile_pattern ON rules(profile_id, pattern);

-- getRuleByPattern* now compare `pattern = ?` against the normalized form (see DNSFilter.normalizePattern:
-- trimmed + lower-cased, regex literals "/.../" keep their case). Bring any legacy rows saved before
-- normalization existed to that form so the indexed lookup keeps detecting them as duplicates.
-- Domain patterns are matched case-insensitively at query time, so this does not change filtering behaviour.
UPDATE rules
SET pattern = LOWER(TRIM(pattern))
WHERE SUBSTR(TRIM(pattern), 1, 1) != '/'
  AND pattern != LOWER(TRIM(pattern));
