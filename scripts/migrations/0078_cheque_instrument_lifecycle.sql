-- 0078: a cheque instrument is a document in its own right.
--
-- It is captured when a credit sale or credit purchase is recorded (the paper
-- changes hands before the bank does), it carries the date the bank cleared it,
-- it can be cancelled when the settlement turned out to be cash, and it links
-- the journal that settled the invoice once the operator posted the clearance.
ALTER TABLE cheque_instruments
    ADD COLUMN IF NOT EXISTS source_doc_type VARCHAR(20),
    ADD COLUMN IF NOT EXISTS source_doc_id VARCHAR(50),
    ADD COLUMN IF NOT EXISTS source_doc_no VARCHAR(100),
    ADD COLUMN IF NOT EXISTS cleared_on DATE,
    ADD COLUMN IF NOT EXISTS cancel_reason VARCHAR(500),
    ADD COLUMN IF NOT EXISTS cancelled_on DATE,
    ADD COLUMN IF NOT EXISTS posted_journal_id VARCHAR(50),
    ADD COLUMN IF NOT EXISTS settlement_account_id VARCHAR(50);

ALTER TABLE cheque_instruments
    DROP CONSTRAINT IF EXISTS cheque_instruments_source_doc_type_check;
ALTER TABLE cheque_instruments
    ADD CONSTRAINT cheque_instruments_source_doc_type_check
    CHECK (source_doc_type IS NULL OR source_doc_type IN ('SALES_INVOICE', 'PURCHASE_INVOICE'));

-- CANCELLED joins the stored statuses: a cheque that turned out to be a cash
-- settlement is kept on file (a cheque number never disappears from the book),
-- it simply stops counting as money on its way to the bank.
ALTER TABLE cheque_instruments
    DROP CONSTRAINT IF EXISTS cheque_instruments_status_check;
ALTER TABLE cheque_instruments
    ADD CONSTRAINT cheque_instruments_status_check
    CHECK (status IN ('UNCLEARED', 'CLEARED', 'CANCELLED'));

CREATE INDEX IF NOT EXISTS idx_cheque_instruments_source_doc
    ON cheque_instruments(source_doc_type, source_doc_id);
CREATE INDEX IF NOT EXISTS idx_cheque_instruments_status
    ON cheque_instruments(branch_id, status, cheque_date_ad);
