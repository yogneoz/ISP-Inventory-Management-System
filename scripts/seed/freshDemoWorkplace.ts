/**
 * My Workplace fixtures for the fresh-demo role employees.
 *
 * The fresh-demo seed replaces the old demo logins with one linked employee
 * per staff role (`EMP-R01`…`EMP-R11`). The canonical HR fixtures remain on
 * the old, now-inactive employees, so without this module the new linked
 * accounts open My Workplace on empty registers. This module gives every
 * role employee its own attendance, leave, documents, custody and posted
 * payslip rows. All rows are demo data and stay inside the employee's branch.
 */
import type { OnboardingRoleEmployee } from './freshDemoAccounts';
import { bsOn, insertRows, type Row } from './fixtureUtils';

const SEED = 'seed:fresh-demo';
const HR_MANAGER_EMAIL = 'onboard.hr.manager@example.com';

const LEAVE_TYPES = [
  { id: 'demo-leave-annual', code: 'ANNUAL', entitlement: 12 },
  { id: 'demo-leave-sick', code: 'SICK', entitlement: 10 },
  { id: 'demo-leave-casual', code: 'CASUAL', entitlement: 6 },
] as const;

const ATTENDANCE_DATES = [
  '2026-12-07',
  '2026-12-08',
  '2026-12-09',
  '2026-12-10',
  '2026-12-11',
];
const PAYROLL_PERIOD_KEY = '2026-12';
const PAYROLL_RUN_DATE = '2026-12-15';
const CUSTODY_PRODUCTS = ['prd-onu-200', 'prd-cbl-drop', 'prd-spl-108'];

const PDF_BYTES = Buffer.from(
  '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n',
  'utf8'
);

export interface OnboardingRoleWorkplaceFixtures {
  leaveBalances: Row[];
  leaveRequests: Row[];
  attendance: Row[];
  documents: Row[];
  custodyMovements: Row[];
  custodyHoldings: Row[];
  payrollRuns: Row[];
  payrollLines: Row[];
}

const slugFor = (employee: OnboardingRoleEmployee): string => employee.code.toLowerCase();

const bankAccountFor = (index: number): string =>
  `0123456790${String(index + 1).padStart(2, '0')}`;

export function buildOnboardingRoleWorkplaceFixtures(
  employees: OnboardingRoleEmployee[]
): OnboardingRoleWorkplaceFixtures {
  const leaveBalances: Row[] = [];
  const leaveRequests: Row[] = [];
  const attendance: Row[] = [];
  const documents: Row[] = [];
  const custodyMovements: Row[] = [];
  const custodyHoldings: Row[] = [];
  const payrollLines: Row[] = [];

  employees.forEach((employee, index) => {
    const slug = slugFor(employee);
    for (const type of LEAVE_TYPES) {
      leaveBalances.push({
        id: `demo-role-leave-balance-${slug}-${type.code.toLowerCase()}`,
        employee_id: employee.id,
        branch_id: employee.branchId,
        leave_type_id: type.id,
        balance_year: 2026,
        entitlement_days: type.entitlement,
        adjustment_days: 0,
        notes: 'Fresh demo leave entitlement.',
        is_demo: true,
        created_by: SEED,
      });
    }

    const approvedType = LEAVE_TYPES[index % LEAVE_TYPES.length];
    leaveRequests.push(
      {
        id: `demo-role-leave-req-${slug}-approved`,
        request_no: `LR-2083-ROLE-${String(index + 1).padStart(2, '0')}A`,
        employee_id: employee.id,
        branch_id: employee.branchId,
        leave_type_id: approvedType.id,
        start_date_ad: '2026-11-17',
        end_date_ad: '2026-11-18',
        start_date_bs: bsOn('2026-11-17'),
        end_date_bs: bsOn('2026-11-18'),
        days_count: 2,
        reason: 'Family event.',
        status: 'APPROVED',
        decided_by: HR_MANAGER_EMAIL,
        decided_at: '2026-11-15T09:00:00Z',
        decision_note: 'Approved after handover.',
        is_demo: true,
        created_by: SEED,
      },
      {
        id: `demo-role-leave-req-${slug}-pending`,
        request_no: `LR-2083-ROLE-${String(index + 1).padStart(2, '0')}B`,
        employee_id: employee.id,
        branch_id: employee.branchId,
        leave_type_id: 'demo-leave-casual',
        start_date_ad: '2026-12-21',
        end_date_ad: '2026-12-21',
        start_date_bs: bsOn('2026-12-21'),
        end_date_bs: bsOn('2026-12-21'),
        days_count: 1,
        reason: 'Personal errand.',
        status: 'PENDING',
        is_demo: true,
        created_by: SEED,
      }
    );

    for (const date of ATTENDANCE_DATES) {
      const halfDay = date === ATTENDANCE_DATES[ATTENDANCE_DATES.length - 1] && index % 4 === 3;
      attendance.push({
        id: `demo-role-att-${slug}-${date}`,
        employee_id: employee.id,
        branch_id: employee.branchId,
        attendance_date_ad: date,
        attendance_date_bs: bsOn(date),
        shift_id: 'demo-shift-morning',
        status: halfDay ? 'HALF_DAY' : 'PRESENT',
        check_in_time: '09:02:00',
        check_out_time: halfDay ? '13:00:00' : '17:10:00',
        overtime_hours: 0,
        notes: 'Fresh demo attendance record.',
        source: 'MANUAL',
        is_demo: true,
        recorded_by: 'superadmin@example.com',
      });
    }

    const nameSlug = employee.name.replace(/\s+/g, '-');
    documents.push(
      {
        id: `demo-role-doc-${slug}-contract`,
        employee_id: employee.id,
        doc_type: 'CONTRACT',
        original_name: `${nameSlug}-Employment-Contract.pdf`,
        mime_type: 'application/pdf',
        byte_size: PDF_BYTES.length,
        storage_key: `demo/hr/${employee.id}/contract.pdf`,
        expires_on_ad: '2027-07-16',
        notes: 'Fresh demo employment contract.',
        content: PDF_BYTES,
        is_demo: true,
        uploaded_by: 'superadmin@example.com',
      },
      {
        id: `demo-role-doc-${slug}-id`,
        employee_id: employee.id,
        doc_type: 'ID_PROOF',
        original_name: `${nameSlug}-Citizenship.pdf`,
        mime_type: 'application/pdf',
        byte_size: PDF_BYTES.length,
        storage_key: `demo/hr/${employee.id}/id-proof.pdf`,
        expires_on_ad: null,
        notes: 'Fresh demo identity proof.',
        content: PDF_BYTES,
        is_demo: true,
        uploaded_by: 'superadmin@example.com',
      }
    );

    const productId = CUSTODY_PRODUCTS[index % CUSTODY_PRODUCTS.length];
    const quantity = (index % 2) + 1;
    const movementAt = `2026-11-22T04:${String(index * 5).padStart(2, '0')}:00Z`;
    custodyMovements.push({
      employee_id: employee.id,
      product_id: productId,
      branch_id: employee.branchId,
      movement_type: 'ISSUE',
      quantity,
      reason: 'Fresh demo equipment issued for daily work.',
      actor: 'Demo Store',
      created_at: movementAt,
    });
    custodyHoldings.push({
      employee_id: employee.id,
      product_id: productId,
      branch_id: employee.branchId,
      quantity,
      updated_at: movementAt,
    });

    const gross = employee.salary;
    const basic = Math.round(gross * 0.6);
    const ssf = Math.round(basic * 0.11);
    const tds = Math.round(gross * 0.05);
    payrollLines.push({
      id: `demo-role-payroll-line-${slug}`,
      run_id: `demo-role-payroll-run-${PAYROLL_PERIOD_KEY}-${employee.branchId.slice(3).toLowerCase()}`,
      employee_id: employee.id,
      employee_code: employee.code,
      employee_name: employee.name,
      bank_name: 'Nabil Bank',
      bank_account: bankAccountFor(index),
      period_key: PAYROLL_PERIOD_KEY,
      salary_id: null,
      basic_amount: basic,
      payable_days: 30,
      lop_days: 0,
      lop_deduction: 0,
      overtime_hours: 0,
      overtime_amount: 0,
      incentive_amount: 0,
      arrears_amount: 0,
      gross_amount: gross,
      tds_amount: tds,
      ssf_amount: ssf,
      employer_ssf_amount: Math.round(basic * 0.2),
      employee_ssf_percent: 11,
      employer_ssf_percent: 20,
      advance_deduction: 0,
      loan_deduction: 0,
      other_deduction: 0,
      paid_amount: 0,
      net_amount: gross - tds - ssf,
    });
  });

  const branchIds = [...new Set(employees.map((employee) => employee.branchId))];
  const payrollRuns: Row[] = branchIds.map((branchId) => {
    const lines = payrollLines.filter((line) => line.run_id.endsWith(branchId.slice(3).toLowerCase()));
    const sum = (field: string): number =>
      lines.reduce((total, line) => total + Number(line[field] ?? 0), 0);
    return {
      id: `demo-role-payroll-run-${PAYROLL_PERIOD_KEY}-${branchId.slice(3).toLowerCase()}`,
      run_no: `PR-2083-ROLE-12-${branchId.slice(3).toUpperCase()}`,
      branch_id: branchId,
      period_key: PAYROLL_PERIOD_KEY,
      run_date_ad: PAYROLL_RUN_DATE,
      run_date_bs: bsOn(PAYROLL_RUN_DATE),
      gross_total: sum('gross_amount'),
      tds_total: sum('tds_amount'),
      ssf_total: sum('ssf_amount'),
      advance_total: 0,
      loan_total: 0,
      other_deduction_total: 0,
      incentive_total: 0,
      arrears_total: 0,
      net_total: sum('net_amount'),
      run_type: 'REGULAR',
      paid_amount_total: 0,
      status: 'POSTED',
      posted_by: 'superadmin@example.com',
      prepared_by: 'superadmin@example.com',
      prepared_at: '2026-12-14T10:00:00Z',
      approved_by: 'superadmin@example.com',
      approved_at: '2026-12-14T11:00:00Z',
      statutory_config_id: 'demo-statutory-fy2083',
      is_demo: true,
    };
  });

  return {
    leaveBalances,
    leaveRequests,
    attendance,
    documents,
    custodyMovements,
    custodyHoldings,
    payrollRuns,
    payrollLines,
  };
}

export async function applyOnboardingRoleWorkplaceFixtures(
  client: any,
  employees: OnboardingRoleEmployee[]
): Promise<Record<string, number>> {
  const fixtures = buildOnboardingRoleWorkplaceFixtures(employees);
  const summary: Record<string, number> = {};
  const put = async (key: string, table: string, columns: string[], rows: Row[]) => {
    summary[key] = rows.length;
    await insertRows(client, table, columns, rows);
  };

  await put(
    'freshRoleLeaveBalances',
    'hr_leave_balances',
    [
      'id', 'employee_id', 'branch_id', 'leave_type_id', 'balance_year', 'entitlement_days',
      'adjustment_days', 'notes', 'is_demo', 'created_by',
    ],
    fixtures.leaveBalances
  );
  await put(
    'freshRoleLeaveRequests',
    'hr_leave_requests',
    [
      'id', 'request_no', 'employee_id', 'branch_id', 'leave_type_id', 'start_date_ad',
      'end_date_ad', 'start_date_bs', 'end_date_bs', 'days_count', 'reason', 'status',
      'decided_by', 'decided_at', 'decision_note', 'is_demo', 'created_by',
    ],
    fixtures.leaveRequests
  );
  await put(
    'freshRoleAttendance',
    'hr_attendance',
    [
      'id', 'employee_id', 'branch_id', 'attendance_date_ad', 'attendance_date_bs', 'shift_id',
      'status', 'check_in_time', 'check_out_time', 'overtime_hours', 'notes', 'source',
      'is_demo', 'recorded_by',
    ],
    fixtures.attendance
  );
  await put(
    'freshRoleDocuments',
    'hr_employee_documents',
    [
      'id', 'employee_id', 'doc_type', 'original_name', 'mime_type', 'byte_size', 'storage_key',
      'expires_on_ad', 'notes', 'content', 'is_demo', 'uploaded_by',
    ],
    fixtures.documents
  );
  await put(
    'freshRoleCustodyMovements',
    'employee_stock_movements',
    [
      'employee_id', 'product_id', 'branch_id', 'movement_type', 'quantity', 'reason', 'actor',
      'created_at',
    ],
    fixtures.custodyMovements
  );
  await put(
    'freshRoleCustodyHoldings',
    'employee_stock_holdings',
    ['employee_id', 'product_id', 'branch_id', 'quantity', 'updated_at'],
    fixtures.custodyHoldings
  );
  await put(
    'freshRolePayrollRuns',
    'payroll_runs',
    [
      'id', 'run_no', 'branch_id', 'period_key', 'run_date_ad', 'run_date_bs', 'gross_total',
      'tds_total', 'ssf_total', 'advance_total', 'loan_total', 'other_deduction_total',
      'incentive_total', 'arrears_total', 'net_total', 'run_type', 'paid_amount_total', 'status',
      'posted_by', 'prepared_by', 'prepared_at', 'approved_by', 'approved_at',
      'statutory_config_id', 'is_demo',
    ],
    fixtures.payrollRuns
  );
  await put(
    'freshRolePayrollLines',
    'payroll_run_lines',
    [
      'id', 'run_id', 'employee_id', 'employee_code', 'employee_name', 'bank_name', 'bank_account',
      'period_key', 'salary_id', 'basic_amount', 'payable_days', 'lop_days', 'lop_deduction',
      'overtime_hours', 'overtime_amount', 'incentive_amount', 'arrears_amount', 'gross_amount',
      'tds_amount', 'ssf_amount', 'employer_ssf_amount', 'employee_ssf_percent',
      'employer_ssf_percent', 'advance_deduction', 'loan_deduction', 'other_deduction',
      'paid_amount', 'net_amount',
    ],
    fixtures.payrollLines
  );

  return summary;
}
