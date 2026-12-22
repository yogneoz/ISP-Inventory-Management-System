-- Purchase invoice document lifecycle for cheque settlement validation.
ALTER TABLE purchase_invoices
  ADD COLUMN IF NOT EXISTS status VARCHAR(30) NOT NULL DEFAULT 'POSTED'
  CHECK (status IN ('POSTED', 'CANCELLED'));
