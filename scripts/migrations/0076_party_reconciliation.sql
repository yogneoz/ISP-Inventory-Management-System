-- ==========================================
-- Party reconciliation
-- ==========================================
-- A reconciliation session snapshots one party's posted subledger lines for a
-- period and records the balance the party's own statement claims. Matching is
-- per line; the session is locked once both sides have been compared.
CREATE TABLE IF NOT EXISTS party_reconciliation_sessions (
    id VARCHAR(60) PRIMARY KEY,
    party_type VARCHAR(10) NOT NULL CHECK (party_type IN ('CUSTOMER', 'SUPPLIER')),
    party_id VARCHAR(100) NOT NULL,
    party_name VARCHAR(200) NOT NULL,
    branch_id VARCHAR(50) REFERENCES branches(id) ON DELETE SET NULL,
    from_date_ad DATE NOT NULL,
    from_date_bs VARCHAR(20) NOT NULL,
    to_date_ad DATE NOT NULL,
    to_date_bs VARCHAR(20) NOT NULL,
    -- The closing balance on the statement the party sent. NULL means the
    -- statement has not been received yet, not a zero balance.
    statement_closing_balance NUMERIC(14, 2),
    notes TEXT,
    status VARCHAR(10) NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'LOCKED')),
    created_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    locked_at TIMESTAMP WITH TIME ZONE,
    locked_by VARCHAR(150),
    CONSTRAINT party_reconciliation_period_check CHECK (from_date_ad <= to_date_ad)
);

-- One open reconciliation per party: a second one would compare the same books
-- twice and disagree with itself.
CREATE UNIQUE INDEX IF NOT EXISTS party_reconciliation_one_open
  ON party_reconciliation_sessions (party_type, party_id)
  WHERE status = 'OPEN';

CREATE INDEX IF NOT EXISTS idx_party_reconciliation_branch
  ON party_reconciliation_sessions (branch_id, created_at DESC);

CREATE TABLE IF NOT EXISTS party_reconciliation_lines (
    id VARCHAR(60) PRIMARY KEY,
    session_id VARCHAR(60) NOT NULL REFERENCES party_reconciliation_sessions(id) ON DELETE CASCADE,
    sort_order INT NOT NULL DEFAULT 0,
    entry_date_ad DATE NOT NULL,
    entry_date_bs VARCHAR(20) NOT NULL,
    reference VARCHAR(120),
    particulars VARCHAR(300),
    debit NUMERIC(14, 2) NOT NULL DEFAULT 0,
    credit NUMERIC(14, 2) NOT NULL DEFAULT 0,
    matched BOOLEAN NOT NULL DEFAULT FALSE,
    note TEXT,
    CONSTRAINT party_reconciliation_lines_one_sided CHECK (
        debit >= 0 AND credit >= 0 AND
        ((debit > 0 AND credit = 0) OR (credit > 0 AND debit = 0) OR (debit = 0 AND credit = 0))
    )
);

CREATE INDEX IF NOT EXISTS idx_party_reconciliation_lines_session
  ON party_reconciliation_lines (session_id, sort_order);
