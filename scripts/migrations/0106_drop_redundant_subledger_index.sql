-- Production-volume follow-up to 0105: the subledger date index was never
-- chosen. The existing idx_gl_subledger_account_branch (account_id, branch_id)
-- plus monthly partition pruning gave the same plan and read time.
DROP INDEX IF EXISTS idx_gl_subledger_account_branch_date;
