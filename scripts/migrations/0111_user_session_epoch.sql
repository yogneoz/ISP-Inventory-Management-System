-- Session control (2026-12-24): a per-user epoch included in the signed token
-- fingerprint. "Sign out other sessions" increments it, which retires every
-- token issued before the increment and lets the caller receive a fresh one.
ALTER TABLE users ADD COLUMN IF NOT EXISTS session_epoch INTEGER NOT NULL DEFAULT 0;
