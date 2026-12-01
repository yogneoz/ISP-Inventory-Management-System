-- ==========================================
-- Manual cheque instruments
-- ==========================================
-- The cheque register derived every row from a posted voucher, so a cheque the
-- office wrote down (a cheque book entry, a deposit slip, an instrument with no
-- invoice behind it) had nowhere to live. This table holds those instruments.
-- A posted cheque still comes from gl_journals: it is not copied here.
CREATE TABLE IF NOT EXISTS cheque_instruments (
    id VARCHAR(60) PRIMARY KEY,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    cheque_no VARCHAR(100) NOT NULL,
    cheque_date_ad DATE NOT NULL,
    cheque_date_bs VARCHAR(20) NOT NULL,
    direction VARCHAR(10) NOT NULL DEFAULT 'ISSUED'
        CHECK (direction IN ('ISSUED', 'RECEIVED')),
    party VARCHAR(200) NOT NULL,
    bank_name VARCHAR(120),
    amount NUMERIC(14, 2) NOT NULL CHECK (amount > 0),
    status VARCHAR(10) NOT NULL DEFAULT 'UNCLEARED'
        CHECK (status IN ('UNCLEARED', 'CLEARED')),
    memo VARCHAR(500),
    created_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT cheque_instruments_number_unique UNIQUE (branch_id, cheque_no)
);

CREATE INDEX IF NOT EXISTS idx_cheque_instruments_date
  ON cheque_instruments (cheque_date_ad, cheque_no);
