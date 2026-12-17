/**
 * Payroll routes. The employee picker's bounded search accepts `gl-view` or
 * `gl-post`. The employee master reads use `hr-employee-view` (or the legacy
 * `gl-payroll-manage`), and writes use `hr-employee-manage` (or the legacy
 * grant), so HR access can be granted without payroll posting. Run reads accept
 * `gl-view` or the HR/payroll grants so HR can follow the draft it prepared;
 * posting/payment stays on `gl-payroll-post`. Payslips and the register use the
 * same run-read gate and are refused before posting by the controller.
 */
import type { Express } from 'express';
import { requirePermission, requirePermissionAny } from '../middleware';
import {
  delete_payrollRunDraft,
  get_employee,
  get_employeeLedger,
  get_employeeUserOptions,
  get_employees,
  get_payrollRun,
  get_payrollRunBankFile,
  get_payrollRunPayslip,
  get_payrollRunPayslips,
  get_payrollRunRegister,
  get_payrollRunSsfExport,
  get_payrollRunTdsCertificate,
  get_payrollRunTdsChallan,
  get_payrollPostings,
  get_payrollRuns,
  patch_employee,
  post_employee,
  transfer_employee,
  post_payrollPayment,
  post_payrollRun,
  post_payrollRunApprove,
  post_payrollRunDraft,
  post_payrollRunPost,
  search_employees,
} from '../controllers/payroll.controller';
import { get_payslipPrint } from '../controllers/pdf.controller';
import {
  get_hrFinalSettlement,
  get_hrFinalSettlements,
  post_hrFinalSettlement,
  post_hrFinalSettlementFinalize,
  post_hrFinalSettlementPreview,
} from '../controllers/hrFinalSettlements.controller';
import {
  get_hrEmployeeLoan,
  get_hrEmployeeLoans,
  post_hrEmployeeLoan,
  post_hrEmployeeLoanRepayment,
} from '../controllers/hrEmployeeLoans.controller';
import {
  delete_hrPayrollSchedule,
  get_hrPayrollPolicy,
  get_hrPayrollSchedules,
  post_hrPayrollSchedule,
  put_hrPayrollPolicy,
} from '../controllers/payrollRules.controller';

export function registerPayrollRoutes(app: Express) {
  // Bounded employee picker for the voucher form. A manual poster may search
  // this slim projection without the employee master; it excludes PAN, SSF and
  // bank details, and the model clamps the page size.
  app.get('/api/employees/search', requirePermissionAny('gl-view', 'gl-post'), async (req, res, next) => {
    search_employees(req as any, res as any).catch(next);
  });
  // Employee master (branch-scoped by the registry and re-checked in-handler).
  // `gl-payroll-manage` remains accepted so existing payroll managers do not
  // lose access before the hr-* defaults are rolled out to their roles.
  app.get('/api/employees', requirePermissionAny('hr-employee-view', 'gl-payroll-manage'), async (req, res, next) => {
    get_employees(req as any, res as any).catch(next);
  });
  app.get('/api/employees/user-options', requirePermissionAny('hr-employee-manage', 'gl-payroll-manage'), async (req, res, next) => {
    get_employeeUserOptions(req as any, res as any).catch(next);
  });
  // Detail read shares the list's gate; the controller masks PII unless the
  // caller also holds the manage grant (or the legacy payroll grant).
  app.get('/api/employees/:id', requirePermissionAny('hr-employee-view', 'gl-payroll-manage'), async (req, res, next) => {
    get_employee(req as any, res as any).catch(next);
  });
  app.post('/api/employees', requirePermissionAny('hr-employee-manage', 'gl-payroll-manage'), async (req, res, next) => {
    post_employee(req as any, res as any).catch(next);
  });
  app.patch('/api/employees/:id', requirePermissionAny('hr-employee-manage', 'gl-payroll-manage'), async (req, res, next) => {
    patch_employee(req as any, res as any).catch(next);
  });
  // A dedicated transfer writes the employee move, its named history event and
  // the audit row together; the generic PATCH remains for ordinary edits.
  app.post('/api/employees/:id/transfer', requirePermissionAny('hr-employee-manage', 'gl-payroll-manage'), async (req, res, next) => {
    transfer_employee(req as any, res as any).catch(next);
  });
  app.get('/api/employees/:id/ledger', requirePermission('gl-view'), async (req, res, next) => {
    get_employeeLedger(req as any, res as any).catch(next);
  });

  // P2-2 payroll rules: branch policy and scheduled bonus/arrears items.
  const payrollRulesRead = requirePermissionAny(
    'gl-view',
    'hr-employee-view',
    'hr-attendance-manage',
    'hr-employee-manage',
    'gl-payroll-manage'
  );
  const payrollRulesWrite = requirePermissionAny('hr-employee-manage', 'gl-payroll-manage');
  app.get('/api/hr/payroll-policy', payrollRulesRead, async (req, res, next) => {
    get_hrPayrollPolicy(req as any, res as any).catch(next);
  });
  app.put('/api/hr/payroll-policy', payrollRulesWrite, async (req, res, next) => {
    put_hrPayrollPolicy(req as any, res as any).catch(next);
  });
  app.get('/api/hr/payroll-schedules', payrollRulesRead, async (req, res, next) => {
    get_hrPayrollSchedules(req as any, res as any).catch(next);
  });
  app.post('/api/hr/payroll-schedules', payrollRulesWrite, async (req, res, next) => {
    post_hrPayrollSchedule(req as any, res as any).catch(next);
  });
  app.delete('/api/hr/payroll-schedules/:id', payrollRulesWrite, async (req, res, next) => {
    delete_hrPayrollSchedule(req as any, res as any).catch(next);
  });

  // P2-3 employee loan/advance ledger.
  app.get('/api/hr/employee-loans', payrollRulesRead, async (req, res, next) => {
    get_hrEmployeeLoans(req as any, res as any).catch(next);
  });
  app.post('/api/hr/employee-loans', payrollRulesWrite, async (req, res, next) => {
    post_hrEmployeeLoan(req as any, res as any).catch(next);
  });
  app.get('/api/hr/employee-loans/:id', payrollRulesRead, async (req, res, next) => {
    get_hrEmployeeLoan(req as any, res as any).catch(next);
  });
  app.post('/api/hr/employee-loans/:id/repayments', payrollRulesWrite, async (req, res, next) => {
    post_hrEmployeeLoanRepayment(req as any, res as any).catch(next);
  });

  // P2-4 exit and final settlement statements.
  app.post('/api/hr/final-settlements/preview', payrollRulesRead, async (req, res, next) => {
    post_hrFinalSettlementPreview(req as any, res as any).catch(next);
  });
  app.get('/api/hr/final-settlements', payrollRulesRead, async (req, res, next) => {
    get_hrFinalSettlements(req as any, res as any).catch(next);
  });
  app.post('/api/hr/final-settlements', payrollRulesWrite, async (req, res, next) => {
    post_hrFinalSettlement(req as any, res as any).catch(next);
  });
  app.get('/api/hr/final-settlements/:id', payrollRulesRead, async (req, res, next) => {
    get_hrFinalSettlement(req as any, res as any).catch(next);
  });
  app.post('/api/hr/final-settlements/:id/finalize', payrollRulesWrite, async (req, res, next) => {
    post_hrFinalSettlementFinalize(req as any, res as any).catch(next);
  });

  // Payroll runs: one journal per posted run, one payment journal when paid.
  // The Finance postings register is a stricter read than a generic run read,
  // so it must be registered before `/:id` and is gated on `gl-view` alone.
  app.get('/api/payroll-runs/postings', requirePermission('gl-view'), async (req, res, next) => {
    get_payrollPostings(req as any, res as any).catch(next);
  });
  app.get(
    '/api/payroll-runs',
    requirePermissionAny('gl-view', 'hr-employee-manage', 'gl-payroll-manage'),
    async (req, res, next) => {
      get_payrollRuns(req as any, res as any).catch(next);
    }
  );
  app.get(
    '/api/payroll-runs/:id',
    requirePermissionAny('gl-view', 'hr-employee-manage', 'gl-payroll-manage'),
    async (req, res, next) => {
      get_payrollRun(req as any, res as any).catch(next);
    }
  );
  // Payslips and the register are read-only projections of posted run-line
  // snapshots. They share the run-read gate; the controller refuses DRAFT and
  // APPROVED runs with a 409 and repeats the branch check.
  const payrollOutputRead = requirePermissionAny(
    'gl-view',
    'hr-employee-manage',
    'gl-payroll-manage'
  );
  app.get('/api/payroll-runs/:id/payslips', payrollOutputRead, async (req, res, next) => {
    get_payrollRunPayslips(req as any, res as any).catch(next);
  });
  app.get(
    '/api/payroll-runs/:id/payslips/:employeeId/print',
    payrollOutputRead,
    async (req, res, next) => {
      get_payslipPrint(req as any, res as any).catch(next);
    }
  );
  app.get('/api/payroll-runs/:id/payslips/:employeeId', payrollOutputRead, async (req, res, next) => {
    get_payrollRunPayslip(req as any, res as any).catch(next);
  });
  app.get('/api/payroll-runs/:id/register', payrollOutputRead, async (req, res, next) => {
    get_payrollRunRegister(req as any, res as any).catch(next);
  });
  // The bank file is the one output that necessarily carries every account
  // number, so it deliberately does not use the broader run-read gate.
  app.get(
    '/api/payroll-runs/:id/bank-file',
    requirePermissionAny('hr-employee-manage', 'gl-payroll-manage'),
    async (req, res, next) => {
      get_payrollRunBankFile(req as any, res as any).catch(next);
    }
  );
  // P2-6 statutory exports carry SSF numbers or PAN, so they use the same
  // manage-only gate as the bank file.
  app.get(
    '/api/payroll-runs/:id/ssf-export',
    requirePermissionAny('hr-employee-manage', 'gl-payroll-manage'),
    async (req, res, next) => {
      get_payrollRunSsfExport(req as any, res as any).catch(next);
    }
  );
  app.get(
    '/api/payroll-runs/:id/tds-challan',
    requirePermissionAny('hr-employee-manage', 'gl-payroll-manage'),
    async (req, res, next) => {
      get_payrollRunTdsChallan(req as any, res as any).catch(next);
    }
  );
  app.get(
    '/api/payroll-runs/:id/tds-certificate',
    requirePermissionAny('hr-employee-manage', 'gl-payroll-manage'),
    async (req, res, next) => {
      get_payrollRunTdsCertificate(req as any, res as any).catch(next);
    }
  );
  app.post('/api/payroll-runs', requirePermission('gl-payroll-post'), async (req, res, next) => {
    post_payrollRun(req as any, res as any).catch(next);
  });
  // Generated runs: HR prepares a DRAFT; Finance approves, posts and pays.
  // The manual direct-post route above stays for imported/legacy payroll.
  app.post(
    '/api/payroll-runs/draft',
    requirePermissionAny('hr-employee-manage', 'gl-payroll-manage'),
    async (req, res, next) => {
      post_payrollRunDraft(req as any, res as any).catch(next);
    }
  );
  app.post('/api/payroll-runs/:id/approve', requirePermission('gl-payroll-post'), async (req, res, next) => {
    post_payrollRunApprove(req as any, res as any).catch(next);
  });
  app.post('/api/payroll-runs/:id/post', requirePermission('gl-payroll-post'), async (req, res, next) => {
    post_payrollRunPost(req as any, res as any).catch(next);
  });
  app.delete(
    '/api/payroll-runs/:id',
    requirePermissionAny('hr-employee-manage', 'gl-payroll-manage'),
    async (req, res, next) => {
      delete_payrollRunDraft(req as any, res as any).catch(next);
    }
  );
  app.post('/api/payroll-runs/:id/pay', requirePermission('gl-payroll-post'), async (req, res, next) => {
    post_payrollPayment(req as any, res as any).catch(next);
  });
}
