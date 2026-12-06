-- 0079: the monthly VAT return is a filed document, not a screen filter.
--
-- The existing register (client/src/features/finance/VatRegister.tsx) lists
-- purchase invoices; the return is the month's assessment: output VAT minus
-- input VAT, with any credit carried into the next month, tied to the two
-- control accounts (5210 output, 2210 input) and locked once filed.
--
-- One row per gl_periods period. A month has exactly one return, so
-- UNIQUE (period_id) makes a second filing a database error rather than a
-- second row nobody notices.
CREATE TABLE IF NOT EXISTS vat_returns (
    id VARCHAR(50) PRIMARY KEY,
    return_number VARCHAR(60) UNIQUE NOT NULL,
    fiscal_year_id VARCHAR(50) NOT NULL REFERENCES fiscal_years(id) ON DELETE RESTRICT,
    period_id VARCHAR(50) NOT NULL REFERENCES gl_periods(id) ON DELETE RESTRICT,
    period_key VARCHAR(7) NOT NULL,
    status VARCHAR(10) NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'FILED')),
    -- The snapshot. A DRAFT is recomputed on every read and these stay zero;
    -- filing writes the figures that were filed, and nothing rewrites them.
    output_vat NUMERIC(14, 2) NOT NULL DEFAULT 0,
    input_vat NUMERIC(14, 2) NOT NULL DEFAULT 0,
    credit_brought_forward NUMERIC(14, 2) NOT NULL DEFAULT 0,
    net_payable NUMERIC(14, 2) NOT NULL DEFAULT 0,
    credit_carried_forward NUMERIC(14, 2) NOT NULL DEFAULT 0,
    taxable_sales NUMERIC(14, 2) NOT NULL DEFAULT 0,
    zero_rated_sales NUMERIC(14, 2) NOT NULL DEFAULT 0,
    exempt_sales NUMERIC(14, 2) NOT NULL DEFAULT 0,
    taxable_purchases NUMERIC(14, 2) NOT NULL DEFAULT 0,
    zero_rated_purchases NUMERIC(14, 2) NOT NULL DEFAULT 0,
    exempt_purchases NUMERIC(14, 2) NOT NULL DEFAULT 0,
    -- The ledger half of the tie-out, stored beside the document half so a
    -- filed return can be audited without recomputing a period that has since
    -- moved.
    gl_output_vat NUMERIC(14, 2) NOT NULL DEFAULT 0,
    gl_input_vat NUMERIC(14, 2) NOT NULL DEFAULT 0,
    filed_at TIMESTAMP WITH TIME ZONE,
    filed_on_ad DATE,
    filed_by VARCHAR(150),
    acknowledgement_no VARCHAR(100),
    note TEXT,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT vat_returns_period_uq UNIQUE (period_id),
    -- A FILED row without a filing time (or the reverse) is not a state that
    -- means anything; the pair moves together or not at all.
    CONSTRAINT vat_returns_filed_ck CHECK ((status = 'FILED') = (filed_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_vat_returns_period ON vat_returns(period_key);
CREATE INDEX IF NOT EXISTS idx_vat_returns_filed
    ON vat_returns(filed_on_ad) WHERE status = 'FILED';
