-- 0112 - statutory profit and loss lines.
--
-- Finance costs, depreciation/amortisation, impairment, bonus, income tax and
-- other comprehensive income need their own statement groups so the P&L and
-- balance sheet can present the auditor's statutory format. The default NFRS
-- chart is remapped only when its seeded legacy rows still exist; operator
-- groups with a different statement group are left alone. The demo lender and
-- recurring depreciation template pointed at 7300 and are corrected to 7410
-- and 7210.

ALTER TABLE gl_account_groups DROP CONSTRAINT IF EXISTS gl_account_groups_statement_group_check;
ALTER TABLE gl_account_groups ADD CONSTRAINT gl_account_groups_statement_group_check CHECK (statement_group IN (
    'CURRENT_ASSET', 'NON_CURRENT_ASSET', 'CURRENT_LIABILITY', 'NON_CURRENT_LIABILITY',
    'EQUITY', 'REVENUE', 'COST_OF_SALES', 'OPERATING_EXPENSE', 'OTHER_INCOME', 'OTHER_EXPENSE',
    'BONUS', 'DEPRECIATION_AMORTISATION', 'IMPAIRMENT', 'FINANCE_COST', 'INCOME_TAX',
    'OTHER_COMPREHENSIVE_INCOME'
));

INSERT INTO gl_account_groups
    (id, parent_id, code, name, account_type, statement_group, normal_balance, sort_order, is_active, is_demo)
VALUES
    ('glg-3200', NULL, '3200', 'Other Comprehensive Income Reserves', 'EQUITY', 'OTHER_COMPREHENSIVE_INCOME', 'CREDIT', 32, TRUE, FALSE),
    ('glg-7150', NULL, '7150', 'Statutory Staff Bonus', 'EXPENSE', 'BONUS', 'DEBIT', 76, TRUE, FALSE),
    ('glg-7200', NULL, '7200', 'Depreciation & Amortisation', 'EXPENSE', 'DEPRECIATION_AMORTISATION', 'DEBIT', 77, TRUE, FALSE),
    ('glg-7240', NULL, '7240', 'Impairment Loss', 'EXPENSE', 'IMPAIRMENT', 'DEBIT', 78, TRUE, FALSE),
    ('glg-7510', NULL, '7510', 'Income Tax Expense', 'EXPENSE', 'INCOME_TAX', 'DEBIT', 80, TRUE, FALSE)
ON CONFLICT DO NOTHING;

UPDATE gl_account_groups
   SET name = 'Finance Costs', statement_group = 'FINANCE_COST', sort_order = 79
 WHERE code = '7400' AND statement_group = 'OTHER_EXPENSE';

UPDATE gl_accounts a
   SET group_id = g.id
  FROM gl_account_groups g
 WHERE g.code = '3200'
   AND a.code IN ('3200', '3210', '3220');

UPDATE gl_accounts a
   SET group_id = g.id
  FROM gl_account_groups g
 WHERE g.code = '7150'
   AND a.code = '7150';

UPDATE gl_accounts a
   SET group_id = g.id
  FROM gl_account_groups g
 WHERE g.code = '7200'
   AND a.code IN ('7200', '7210', '7220', '7230');

UPDATE gl_accounts a
   SET group_id = g.id
  FROM gl_account_groups g
 WHERE g.code = '7240'
   AND a.code = '7240';

UPDATE gl_accounts a
   SET group_id = g.id
  FROM gl_account_groups g
 WHERE g.code = '7510'
   AND a.code IN ('7510', '7520');

-- The seeded demo lender and depreciation template used 7300, the general
-- operating expense account, instead of the dedicated interest and
-- depreciation accounts. Correct only the known demo rows.
UPDATE lenders
   SET default_interest_account_id = 'gla-7410'
 WHERE id = 'demo-lender-bank'
   AND default_interest_account_id = 'gla-7300';

UPDATE gl_recurring_template_lines
   SET account_id = 'gla-7210'
 WHERE template_id = 'demo-recurring-depreciation'
   AND line_no = 1
   AND account_id = 'gla-7300';
