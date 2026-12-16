-- 0087: archive a deleted posted journal with its reason and acting user.
--
-- Additive: a new table holds the full JSON snapshot of the journal, its lines
-- and its subledger rows, together with the typed reason and the actor. No
-- foreign keys, so the archive outlives the rows it describes. Fresh installs
-- get the same table from scripts/schema.sql.
CREATE TABLE IF NOT EXISTS accounting_deletion_archives (
    id VARCHAR(50) NOT NULL PRIMARY KEY,
    journal_id VARCHAR(50) NOT NULL,
    journal_no VARCHAR(50) NOT NULL,
    branch_id VARCHAR(50) NOT NULL,
    journal_date_ad DATE NOT NULL,
    journal_date_bs VARCHAR(30) NOT NULL,
    reason TEXT NOT NULL CHECK (char_length(btrim(reason)) >= 3),
    deleted_by_email VARCHAR(150) NOT NULL,
    deleted_by_name VARCHAR(150) NOT NULL,
    journal_snapshot JSONB NOT NULL,
    lines_snapshot JSONB NOT NULL,
    subledger_snapshot JSONB NOT NULL,
    deleted_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- An installation that applied the earlier schema draft already has the table
-- without the BS pair; add it before the indexes so both paths converge.
ALTER TABLE accounting_deletion_archives
  ADD COLUMN IF NOT EXISTS journal_date_bs VARCHAR(30);
UPDATE accounting_deletion_archives SET journal_date_bs = '' WHERE journal_date_bs IS NULL;
ALTER TABLE accounting_deletion_archives ALTER COLUMN journal_date_bs SET NOT NULL;

CREATE INDEX IF NOT EXISTS idx_accounting_deletion_archives_journal
    ON accounting_deletion_archives(journal_id);
CREATE INDEX IF NOT EXISTS idx_accounting_deletion_archives_deleted_at
    ON accounting_deletion_archives(deleted_at DESC);
