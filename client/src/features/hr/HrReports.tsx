/**
 * People & HR → HR Reports.
 *
 * Read-only workforce analytics: current active headcount (by branch and
 * department), stored separations over the selected period, current-year leave
 * balances in days, plus payroll cost, overtime and SSF/TDS filing figures from
 * posted payroll run lines. The server derives the branch scope from the
 * session; this screen sends no employee, tenant or branch selector.
 *
 * Separations come only from employees.separation_date_ad. The rate uses the
 * period-start headcount among employees with a recorded joining date and is
 * shown as unavailable when that baseline is incomplete.
 */
import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  CalendarCheck,
  Clock,
  FileBarChart,
  Landmark,
  Play,
  RefreshCw,
  Scale,
  ShieldCheck,
  Trash2,
  UserMinus,
  Users,
  Wallet,
} from 'lucide-react';
import { PageHeader } from '../../components/common/PageHeader';
import { invalidateReportCache } from '../../utils/reportCache';
import { PeriodRangeField } from '../../components/common/PeriodRangeField';
import { BsPeriodPicker } from '../../components/common/BsPeriodPicker';
import { useActivationKey } from '../../components/common/KeepMounted';
import { useRegisterPeriodFilter } from '../../hooks/useRegisterPeriodFilter';
import { periodSelectionParams, periodSelectionWindow } from '../../utils/periodSelection';
import { api } from '../../services/api';
import type {
  HrAlertsResponse,
  HrEmployeeRetentionResponse,
  HrEmployeeRetentionRow,
  HrJobSummary,
  HrJobsResponse,
  HrPayrollReport,
  HrReportDepartmentRow,
  HrReportHeadcountRow,
  HrReportLeaveTypeRow,
  HrReportOvertimeBranchRow,
  HrReportOvertimeDepartmentRow,
  HrReportAttritionBranchRow,
  HrReportOvertimeEmployeeRow,
  HrReportPayrollCostBranchRow,
  HrReportPayrollCostPeriodRow,
  HrReportStatutoryPeriodRow,
  HrSensitiveAccessLogResponse,
  HrWorkforceReport,
} from '../../services/api';
import type { User } from '../../types';
import { formatMoney } from '../../utils/nprFormat';
import { isOperationAllowed } from '../../utils/permissions';

interface HrReportsProps {
  currentUser?: User | null;
  /** Header calendar for the period controls; the server read resolves AD bounds. */
  dateMode?: 'BS' | 'AD';
}

const panel =
  'rounded-2xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-slate-900/40';
const errorBox =
  'flex items-start gap-2 rounded-xl border border-rose-300 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-800 dark:border-rose-500/40 dark:bg-rose-950/30 dark:text-rose-300';
const labelClass = 'text-[10px] font-semibold uppercase tracking-wide text-slate-400';
const mutedText = 'text-[10px] text-slate-400';

const formatDays = (value: number | null | undefined): string => {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return '—';
  return Number(value).toLocaleString('en-US', { maximumFractionDigits: 2 });
};

const formatRunTime = (value: string | null | undefined): string =>
  value ? value.slice(0, 19).replace('T', ' ') : '—';

const retentionStatusLabel = (status: HrEmployeeRetentionRow['status']): string => {
  switch (status) {
    case 'ELIGIBLE_FOR_ANONYMISATION':
      return 'Eligible for anonymisation';
    case 'ELIGIBLE_FOR_PURGE':
      return 'Eligible for purge';
    default:
      return status.charAt(0) + status.slice(1).toLowerCase();
  }
};

const retentionStatusClass = (status: HrEmployeeRetentionRow['status']): string => {
  if (status === 'ELIGIBLE_FOR_ANONYMISATION' || status === 'ELIGIBLE_FOR_PURGE') {
    return 'border-amber-300 bg-amber-50 text-amber-700 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-300';
  }
  if (status === 'ANONYMISED' || status === 'PURGED') {
    return 'border-emerald-300 bg-emerald-50 text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300';
  }
  return 'border-slate-300 bg-slate-50 text-slate-600 dark:border-slate-700 dark:bg-slate-900/40 dark:text-slate-300';
};

const SummaryCard: React.FC<{
  label: string;
  value: string | number;
  hint?: string;
  icon: React.ReactNode;
}> = ({ label, value, hint, icon }) => (
  <div className={`${panel} flex items-start justify-between gap-3`}>
    <div>
      <p className={labelClass}>{label}</p>
      <p className="mt-1 text-lg font-semibold text-slate-800 dark:text-slate-100">{value}</p>
      {hint && <p className={`mt-0.5 ${mutedText}`}>{hint}</p>}
    </div>
    <span className="rounded-xl bg-slate-100 p-2 text-slate-500 dark:bg-slate-800 dark:text-slate-300">
      {icon}
    </span>
  </div>
);

const HeadcountTable: React.FC<{ rows: HrReportHeadcountRow[] }> = ({ rows }) => (
  <div className="bg-white dark:bg-[#0f1218] mt-2 overflow-x-auto">
    <table className="w-full text-left text-xs">
      <thead>
        <tr className="border-b border-slate-100 text-[10px] uppercase tracking-wide text-slate-400 dark:border-slate-800">
          <th className="px-1 py-2 font-semibold">Branch</th>
          <th className="px-1 py-2 text-right font-semibold">Employees</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.branchId} className="border-b border-slate-100 last:border-0 dark:border-slate-800">
            <td className="px-1 py-2 text-slate-600 dark:text-slate-300">{row.branchName}</td>
            <td className="px-1 py-2 text-right font-medium text-slate-700 dark:text-slate-200">
              {row.count}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  </div>
);

const DepartmentTable: React.FC<{ rows: HrReportDepartmentRow[] }> = ({ rows }) => (
  <div className="bg-white dark:bg-[#0f1218] mt-2 overflow-x-auto">
    <table className="w-full text-left text-xs">
      <thead>
        <tr className="border-b border-slate-100 text-[10px] uppercase tracking-wide text-slate-400 dark:border-slate-800">
          <th className="px-1 py-2 font-semibold">Department</th>
          <th className="px-1 py-2 text-right font-semibold">Employees</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.department} className="border-b border-slate-100 last:border-0 dark:border-slate-800">
            <td className="px-1 py-2 text-slate-600 dark:text-slate-300">{row.department}</td>
            <td className="px-1 py-2 text-right font-medium text-slate-700 dark:text-slate-200">
              {row.count}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  </div>
);

const LeaveTable: React.FC<{ rows: HrReportLeaveTypeRow[] }> = ({ rows }) => (
  <div className="bg-white dark:bg-[#0f1218] mt-3 overflow-x-auto">
    <table className="w-full text-left text-xs">
      <thead>
        <tr className="border-b border-slate-100 text-[10px] uppercase tracking-wide text-slate-400 dark:border-slate-800">
          <th className="px-1 py-2 font-semibold">Leave type</th>
          <th className="px-1 py-2 text-right font-semibold">Employees</th>
          <th className="px-1 py-2 text-right font-semibold">Entitled</th>
          <th className="px-1 py-2 text-right font-semibold">Used</th>
          <th className="px-1 py-2 text-right font-semibold">Remaining</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr
            key={row.leaveTypeId}
            className="border-b border-slate-100 last:border-0 dark:border-slate-800"
          >
            <td className="px-1 py-2 text-slate-600 dark:text-slate-300">
              {row.leaveTypeName}
              {!row.leaveTypePaid && <span className={`ml-2 ${mutedText}`}>Unpaid</span>}
            </td>
            <td className="px-1 py-2 text-right text-slate-600 dark:text-slate-300">
              {row.employeeCount}
            </td>
            <td className="px-1 py-2 text-right text-slate-600 dark:text-slate-300">
              {formatDays(row.entitlementDays)}
            </td>
            <td className="px-1 py-2 text-right text-slate-600 dark:text-slate-300">
              {formatDays(row.usedDays)}
            </td>
            <td className="px-1 py-2 text-right font-medium text-slate-700 dark:text-slate-200">
              {formatDays(row.remainingDays)}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  </div>
);

const AttritionTable: React.FC<{ rows: HrReportAttritionBranchRow[] }> = ({ rows }) => (
  <div className="bg-white dark:bg-[#0f1218] mt-3 overflow-x-auto">
    <table className="w-full text-left text-xs">
      <thead>
        <tr className="border-b border-slate-100 text-[10px] uppercase tracking-wide text-slate-400 dark:border-slate-800">
          <th className="px-1 py-2 font-semibold">Branch</th>
          <th className="px-1 py-2 text-right font-semibold">Separations</th>
          <th className="px-1 py-2 text-right font-semibold">Headcount at start</th>
          <th className="px-1 py-2 text-right font-semibold">Rate</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.branchId} className="border-b border-slate-100 last:border-0 dark:border-slate-800">
            <td className="px-1 py-2 text-slate-600 dark:text-slate-300">{row.branchName}</td>
            <td className="px-1 py-2 text-right text-slate-600 dark:text-slate-300">
              {row.separations}
            </td>
            <td className="px-1 py-2 text-right text-slate-600 dark:text-slate-300">
              {row.headcountAtStart}
            </td>
            <td className="px-1 py-2 text-right font-medium text-slate-700 dark:text-slate-200">
              {row.ratePercent === null ? '—' : `${formatDays(row.ratePercent)}%`}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  </div>
);

const PayrollCostBranchTable: React.FC<{ rows: HrReportPayrollCostBranchRow[] }> = ({ rows }) => (
  <div className="bg-white dark:bg-[#0f1218] mt-2 overflow-x-auto">
    <table className="w-full text-left text-xs">
      <thead>
        <tr className="border-b border-slate-100 text-[10px] uppercase tracking-wide text-slate-400 dark:border-slate-800">
          <th className="px-1 py-2 font-semibold">Branch</th>
          <th className="px-1 py-2 text-right font-semibold">Runs</th>
          <th className="px-1 py-2 text-right font-semibold">Gross</th>
          <th className="px-1 py-2 text-right font-semibold">Employer SSF</th>
          <th className="px-1 py-2 text-right font-semibold">Allowances</th>
          <th className="px-1 py-2 text-right font-semibold">Deductions</th>
          <th className="px-1 py-2 text-right font-semibold">Net</th>
          <th className="px-1 py-2 text-right font-semibold">Cost</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.branchId} className="border-b border-slate-100 last:border-0 dark:border-slate-800">
            <td className="px-1 py-2 text-slate-600 dark:text-slate-300">{row.branchName}</td>
            <td className="px-1 py-2 text-right text-slate-600 dark:text-slate-300">{row.runCount}</td>
            <td className="px-1 py-2 text-right text-slate-600 dark:text-slate-300">
              {formatMoney(row.gross)}
            </td>
            <td className="px-1 py-2 text-right text-slate-600 dark:text-slate-300">
              {formatMoney(row.employerSsf)}
            </td>
            <td className="px-1 py-2 text-right text-slate-600 dark:text-slate-300">
              {formatMoney(row.allowances)}
            </td>
            <td className="px-1 py-2 text-right text-slate-600 dark:text-slate-300">
              {formatMoney(row.deductions)}
            </td>
            <td className="px-1 py-2 text-right font-medium text-slate-700 dark:text-slate-200">
              {formatMoney(row.net)}
            </td>
            <td className="px-1 py-2 text-right font-semibold text-slate-700 dark:text-slate-200">
              {formatMoney(row.totalCost)}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  </div>
);

const PayrollCostPeriodTable: React.FC<{ rows: HrReportPayrollCostPeriodRow[] }> = ({ rows }) => (
  <div className="bg-white dark:bg-[#0f1218] mt-2 overflow-x-auto">
    <table className="w-full text-left text-xs">
      <thead>
        <tr className="border-b border-slate-100 text-[10px] uppercase tracking-wide text-slate-400 dark:border-slate-800">
          <th className="px-1 py-2 font-semibold">Pay period</th>
          <th className="px-1 py-2 text-right font-semibold">Runs</th>
          <th className="px-1 py-2 text-right font-semibold">Gross</th>
          <th className="px-1 py-2 text-right font-semibold">Employer SSF</th>
          <th className="px-1 py-2 text-right font-semibold">Allowances</th>
          <th className="px-1 py-2 text-right font-semibold">Deductions</th>
          <th className="px-1 py-2 text-right font-semibold">Net</th>
          <th className="px-1 py-2 text-right font-semibold">Cost</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.periodKey} className="border-b border-slate-100 last:border-0 dark:border-slate-800">
            <td className="px-1 py-2 text-slate-600 dark:text-slate-300">{row.periodKey}</td>
            <td className="px-1 py-2 text-right text-slate-600 dark:text-slate-300">{row.runCount}</td>
            <td className="px-1 py-2 text-right text-slate-600 dark:text-slate-300">
              {formatMoney(row.gross)}
            </td>
            <td className="px-1 py-2 text-right text-slate-600 dark:text-slate-300">
              {formatMoney(row.employerSsf)}
            </td>
            <td className="px-1 py-2 text-right text-slate-600 dark:text-slate-300">
              {formatMoney(row.allowances)}
            </td>
            <td className="px-1 py-2 text-right text-slate-600 dark:text-slate-300">
              {formatMoney(row.deductions)}
            </td>
            <td className="px-1 py-2 text-right font-medium text-slate-700 dark:text-slate-200">
              {formatMoney(row.net)}
            </td>
            <td className="px-1 py-2 text-right font-semibold text-slate-700 dark:text-slate-200">
              {formatMoney(row.totalCost)}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  </div>
);

const OvertimeBranchTable: React.FC<{ rows: HrReportOvertimeBranchRow[] }> = ({ rows }) => (
  <div className="bg-white dark:bg-[#0f1218] mt-2 overflow-x-auto">
    <table className="w-full text-left text-xs">
      <thead>
        <tr className="border-b border-slate-100 text-[10px] uppercase tracking-wide text-slate-400 dark:border-slate-800">
          <th className="px-1 py-2 font-semibold">Branch</th>
          <th className="px-1 py-2 text-right font-semibold">Employees</th>
          <th className="px-1 py-2 text-right font-semibold">Hours</th>
          <th className="px-1 py-2 text-right font-semibold">Paid</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.branchId} className="border-b border-slate-100 last:border-0 dark:border-slate-800">
            <td className="px-1 py-2 text-slate-600 dark:text-slate-300">{row.branchName}</td>
            <td className="px-1 py-2 text-right text-slate-600 dark:text-slate-300">{row.employeeCount}</td>
            <td className="px-1 py-2 text-right text-slate-600 dark:text-slate-300">
              {formatDays(row.overtimeHours)}
            </td>
            <td className="px-1 py-2 text-right font-medium text-slate-700 dark:text-slate-200">
              {formatMoney(row.overtimeAmount)}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  </div>
);

const OvertimeDepartmentTable: React.FC<{ rows: HrReportOvertimeDepartmentRow[] }> = ({ rows }) => (
  <div className="bg-white dark:bg-[#0f1218] mt-2 overflow-x-auto">
    <table className="w-full text-left text-xs">
      <thead>
        <tr className="border-b border-slate-100 text-[10px] uppercase tracking-wide text-slate-400 dark:border-slate-800">
          <th className="px-1 py-2 font-semibold">Department</th>
          <th className="px-1 py-2 text-right font-semibold">Employees</th>
          <th className="px-1 py-2 text-right font-semibold">Hours</th>
          <th className="px-1 py-2 text-right font-semibold">Paid</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.department} className="border-b border-slate-100 last:border-0 dark:border-slate-800">
            <td className="px-1 py-2 text-slate-600 dark:text-slate-300">{row.department}</td>
            <td className="px-1 py-2 text-right text-slate-600 dark:text-slate-300">{row.employeeCount}</td>
            <td className="px-1 py-2 text-right text-slate-600 dark:text-slate-300">
              {formatDays(row.overtimeHours)}
            </td>
            <td className="px-1 py-2 text-right font-medium text-slate-700 dark:text-slate-200">
              {formatMoney(row.overtimeAmount)}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  </div>
);

const OvertimeEmployeeTable: React.FC<{ rows: HrReportOvertimeEmployeeRow[] }> = ({ rows }) => (
  <div className="bg-white dark:bg-[#0f1218] mt-3 overflow-x-auto">
    <table className="w-full text-left text-xs">
      <thead>
        <tr className="border-b border-slate-100 text-[10px] uppercase tracking-wide text-slate-400 dark:border-slate-800">
          <th className="px-1 py-2 font-semibold">Employee</th>
          <th className="px-1 py-2 font-semibold">Branch</th>
          <th className="px-1 py-2 font-semibold">Department</th>
          <th className="px-1 py-2 text-right font-semibold">Runs</th>
          <th className="px-1 py-2 text-right font-semibold">Hours</th>
          <th className="px-1 py-2 text-right font-semibold">Paid</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={`${row.branchId}:${row.employeeId}`} className="border-b border-slate-100 last:border-0 dark:border-slate-800">
            <td className="px-1 py-2 text-slate-600 dark:text-slate-300">
              {row.employeeName} <span className={mutedText}>{row.employeeCode}</span>
            </td>
            <td className="px-1 py-2 text-slate-600 dark:text-slate-300">{row.branchName}</td>
            <td className="px-1 py-2 text-slate-600 dark:text-slate-300">{row.department}</td>
            <td className="px-1 py-2 text-right text-slate-600 dark:text-slate-300">{row.runCount}</td>
            <td className="px-1 py-2 text-right text-slate-600 dark:text-slate-300">
              {formatDays(row.overtimeHours)}
            </td>
            <td className="px-1 py-2 text-right font-medium text-slate-700 dark:text-slate-200">
              {formatMoney(row.overtimeAmount)}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  </div>
);

const StatutoryTable: React.FC<{ rows: HrReportStatutoryPeriodRow[] }> = ({ rows }) => (
  <div className="bg-white dark:bg-[#0f1218] mt-3 overflow-x-auto">
    <table className="w-full text-left text-xs">
      <thead>
        <tr className="border-b border-slate-100 text-[10px] uppercase tracking-wide text-slate-400 dark:border-slate-800">
          <th className="px-1 py-2 font-semibold">Pay period</th>
          <th className="px-1 py-2 text-right font-semibold">Payslips</th>
          <th className="px-1 py-2 text-right font-semibold">Employee SSF</th>
          <th className="px-1 py-2 text-right font-semibold">Employer SSF</th>
          <th className="px-1 py-2 text-right font-semibold">Total SSF</th>
          <th className="px-1 py-2 text-right font-semibold">TDS withheld</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.periodKey} className="border-b border-slate-100 last:border-0 dark:border-slate-800">
            <td className="px-1 py-2 text-slate-600 dark:text-slate-300">{row.periodKey}</td>
            <td className="px-1 py-2 text-right text-slate-600 dark:text-slate-300">{row.payslipCount}</td>
            <td className="px-1 py-2 text-right text-slate-600 dark:text-slate-300">
              {formatMoney(row.employeeSsf)}
            </td>
            <td className="px-1 py-2 text-right text-slate-600 dark:text-slate-300">
              {formatMoney(row.employerSsf)}
            </td>
            <td className="px-1 py-2 text-right font-medium text-slate-700 dark:text-slate-200">
              {formatMoney(row.totalSsf)}
            </td>
            <td className="px-1 py-2 text-right font-medium text-slate-700 dark:text-slate-200">
              {formatMoney(row.tds)}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  </div>
);

export const HrReports: React.FC<HrReportsProps> = ({ currentUser, dateMode = 'AD' }) => {
  const allowed =
    isOperationAllowed('hr-employee-view', currentUser?.role) ||
    isOperationAllowed('gl-payroll-manage', currentUser?.role);
  const canManageJobs =
    isOperationAllowed('hr-attendance-manage', currentUser?.role) ||
    isOperationAllowed('gl-payroll-manage', currentUser?.role);
  const canManageRetention =
    isOperationAllowed('hr-employee-manage', currentUser?.role) ||
    isOperationAllowed('gl-payroll-manage', currentUser?.role);
  const activationKey = useActivationKey('hr-reports');
  const period = useRegisterPeriodFilter();
  const periodParams = periodSelectionParams(
    period.pickerSelection
  );
  const [report, setReport] = useState<HrWorkforceReport | null>(null);
  const [payroll, setPayroll] = useState<HrPayrollReport | null>(null);
  const [alerts, setAlerts] = useState<HrAlertsResponse | null>(null);
  const [accessLog, setAccessLog] = useState<HrSensitiveAccessLogResponse | null>(null);
  const [jobs, setJobs] = useState<HrJobsResponse | null>(null);
  const [retention, setRetention] = useState<HrEmployeeRetentionResponse | null>(null);
  const [jobPeriods, setJobPeriods] = useState<Record<string, string>>({});
  const [jobBusyKey, setJobBusyKey] = useState('');
  const [jobError, setJobError] = useState('');
  const [jobNotice, setJobNotice] = useState('');
  const [retentionCodes, setRetentionCodes] = useState<Record<string, string>>({});
  const [retentionBusy, setRetentionBusy] = useState('');
  const [retentionError, setRetentionError] = useState('');
  const [retentionNotice, setRetentionNotice] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    if (!allowed) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError('');
    try {
      const [nextReport, nextPayroll, nextAlerts, nextAccessLog, nextJobs, nextRetention] =
        await Promise.all([
          api.getHrWorkforceReport({ ...periodParams }),
          api.getHrPayrollReport({ ...periodParams }),
          api.getHrAlerts(),
          api.getHrSensitiveAccessLog(),
          api.getHrJobs(),
          api.getHrEmployeeRetention(),
        ]);
      setReport(nextReport);
      setPayroll(nextPayroll);
      setAlerts(nextAlerts);
      setAccessLog(nextAccessLog);
      setJobs(nextJobs);
      setRetention(nextRetention);
    } catch (err: any) {
      setError(err?.message || 'The HR reports could not be loaded.');
      setReport(null);
      setPayroll(null);
      setAlerts(null);
      setAccessLog(null);
      setJobs(null);
      setRetention(null);
    } finally {
      setLoading(false);
    }
  }, [allowed, period.from, period.to, period.selection]);

  const runScheduledJob = async (job: HrJobSummary) => {
    const periodKey = (jobPeriods[job.key] ?? job.suggestedPeriodKey ?? '').trim();
    setJobError('');
    setJobNotice('');
    setJobBusyKey(job.key);
    try {
      const result = await api.runHrJob(job.key, { periodKey });
      setJobNotice(
        result.skipped
          ? `${job.name} already completed for ${result.periodKey}; no duplicate run was made.`
          : `${job.name} completed for ${result.periodKey}.`
      );
      await load();
    } catch (err: any) {
      setJobError(err?.message || `${job.name} could not be run.`);
    } finally {
      setJobBusyKey('');
    }
  };

  const actOnRetention = async (
    row: HrEmployeeRetentionRow,
    action: 'anonymise' | 'purge'
  ) => {
    const confirmEmployeeCode = (retentionCodes[row.id] || '').trim();
    const actionLabel = action === 'anonymise' ? 'anonymisation' : 'the purge';
    setRetentionError('');
    setRetentionNotice('');
    if (!confirmEmployeeCode) {
      setRetentionError(`Type the employee code to confirm ${actionLabel}.`);
      return;
    }
    setRetentionBusy(`${row.id}:${action}`);
    try {
      if (action === 'anonymise') {
        await api.anonymiseHrEmployee(row.id, confirmEmployeeCode);
        setRetentionNotice(`${row.employeeCode} was anonymised. Payroll history is kept.`);
      } else {
        await api.purgeHrEmployee(row.id, confirmEmployeeCode);
        setRetentionNotice(`${row.employeeCode} was purged. Payroll and ledger history is kept.`);
      }
      setRetentionCodes((prev) => ({ ...prev, [row.id]: '' }));
      await load();
    } catch (err: any) {
      setRetentionError(err?.message || `The ${action} could not be completed.`);
    } finally {
      setRetentionBusy('');
    }
  };

  useEffect(() => {
    if (!allowed) return;
    void load();
    // The activation key is the tab-reactivation contract pinned by the source guard.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allowed, load, activationKey]);

  if (!allowed) {
    return (
      <div className="space-y-4">
        <PageHeader
          title="HR Reports"
          description="Workforce, payroll cost and statutory reports."
          icon={<FileBarChart className="h-5 w-5 text-emerald-500" />}
        />
        <div className={errorBox} role="alert">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>You do not have permission to view HR reports.</span>
        </div>
      </div>
    );
  }

  const periodLabel = report
    ? `${report.period.fromAD} to ${report.period.toAD}`
    : `${period.from} to ${period.to}`;
  const windowLabel =
    report?.window?.label ||
    periodSelectionWindow(period.pickerSelection, period.bsMonths)?.label ||
    '';
  const scopeLabel = report?.scope.branchId
    ? `Branch ${report.scope.branchId}`
    : 'All permitted branches';

  return (
    <div className="space-y-4">
      <PageHeader
        title="HR Reports"
        description="Read-only workforce, payroll cost and statutory reports."
        icon={<FileBarChart className="h-5 w-5 text-emerald-500" />}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <PeriodRangeField
              from={period.draft.from}
              to={period.draft.to}
              onChange={(range) => {
                period.setFrom(range.from);
                period.setTo(range.to);
              }}
              label="Period"
              startAriaLabel="HR report from"
              endAriaLabel="HR report to"
              requireEnd={false}
              pending={period.pending}
              mode={dateMode}
            />
            <BsPeriodPicker
              enabled={period.dualDateEnabled}
              months={period.bsMonths}
              fiscalYear={period.bsFiscalYear}
              selection={period.pickerSelection}
              onSelect={period.selectBsPeriod}
            />
            {period.pending && (
              <button
                type="button"
                onClick={period.applyPeriod}
                disabled={loading}
                className="rounded-xl bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50 dark:bg-white dark:text-slate-900"
              >
                Apply
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                invalidateReportCache();
                void load();
              }}
              disabled={loading}
              aria-label="Refresh HR report"
              className="flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-200 disabled:opacity-50 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <RefreshCw className={`h-3.5 w-3.5 text-slate-400 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </div>
        }
      />

      <div className="flex flex-wrap gap-x-6 gap-y-1 text-[10px] text-slate-400">
        <span>Reporting period: {periodLabel}</span>
        {windowLabel && <span>Window: {windowLabel}</span>}
        <span>Scope: {scopeLabel}</span>
        <span>Headcount is current as of {report?.asOf || 'the latest read'}.</span>
      </div>

      {error && (
        <div className={errorBox} role="alert">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {alerts?.jobFailureWarning?.warning && (
        <div className={errorBox} role="alert" aria-label="Scheduled HR job failure">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            Scheduled HR job failure:{' '}
            {alerts.jobFailureWarning.jobs
              .map(
                (job) =>
                  `${job.name}${job.periodKey ? ` (${job.periodKey})` : ''}${
                    job.errorMessage ? ` — ${job.errorMessage}` : ''
                  }`
              )
              .join('; ')}
            . Ask an HR manager to re-run the scheduled job after fixing the cause.{' '}
            <a href="#hr-jobs" className="font-semibold underline">
              Open scheduled HR jobs
            </a>
            .
          </span>
        </div>
      )}

      {loading && (!report || !payroll) ? (
        <section className={panel}>
          <p className="px-1 py-6 text-center text-xs text-slate-400">Loading the HR reports…</p>
        </section>
      ) : !report || !payroll ? (
        <section className={panel}>
          <p className="px-1 py-6 text-center text-xs text-slate-400">
            No report is available for this period.
          </p>
        </section>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <SummaryCard
              label="Active headcount"
              value={report.headcount.total.toLocaleString('en-US')}
              hint="Current active employees"
              icon={<Users className="h-4 w-4" />}
            />
            <SummaryCard
              label="Separations"
              value={report.attrition.separations.toLocaleString('en-US')}
              hint={
                report.attrition.ratePercent === null
                  ? `Rate unavailable · ${periodLabel}`
                  : `${formatDays(report.attrition.ratePercent)}% of period-start headcount`
              }
              icon={<UserMinus className="h-4 w-4" />}
            />
            <SummaryCard
              label="Leave remaining"
              value={`${formatDays(report.leaveLiability.totalRemainingDays)} days`}
              hint={`Balance year ${report.leaveLiability.balanceYear} · current workforce`}
              icon={<Scale className="h-4 w-4" />}
            />
            <SummaryCard
              label="Attendance"
              value={`${report.attendance.presentDays.toLocaleString('en-US')} present`}
              hint={`${report.attendance.absentDays} absent · ${report.attendance.leaveDays} leave · ${formatDays(report.attendance.overtimeHours)} OT hrs`}
              icon={<CalendarCheck className="h-4 w-4" />}
            />
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <SummaryCard
              label="Gross payroll"
              value={formatMoney(payroll.payrollCost.totals.gross)}
              hint={`${payroll.payrollCost.totals.runCount} posted/paid run${
                payroll.payrollCost.totals.runCount === 1 ? '' : 's'
              }`}
              icon={<Wallet className="h-4 w-4" />}
            />
            <SummaryCard
              label="Employment cost"
              value={formatMoney(payroll.payrollCost.totals.totalCost)}
              hint={`Gross ${formatMoney(payroll.payrollCost.totals.gross)} + employer SSF ${formatMoney(
                payroll.payrollCost.totals.employerSsf
              )}`}
              icon={<Landmark className="h-4 w-4" />}
            />
            <SummaryCard
              label="Overtime"
              value={`${formatDays(payroll.overtime.totals.overtimeHours)} hrs`}
              hint={`${formatMoney(payroll.overtime.totals.overtimeAmount)} paid`}
              icon={<Clock className="h-4 w-4" />}
            />
            <SummaryCard
              label="SSF + TDS withheld"
              value={formatMoney(
                payroll.statutory.totals.employeeSsf + payroll.statutory.totals.tds
              )}
              hint="Employee SSF and TDS"
              icon={<Landmark className="h-4 w-4" />}
            />
          </div>

          <section className={panel} aria-label="HR compliance alerts">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-slate-800 dark:text-slate-100">
                  HR compliance alerts
                </h3>
                <p className={`mt-0.5 ${mutedText}`}>
                  Expiry and missing master data within {alerts?.withinDays ?? 30} days as of{' '}
                  {alerts?.asOfAD || 'the latest read'}.
                </p>
              </div>
              <span className="text-[10px] text-slate-400">
                {alerts?.summary.total ?? 0} alert{alerts?.summary.total === 1 ? '' : 's'}
              </span>
            </div>
            {!alerts || alerts.summary.total === 0 ? (
              <p className="px-1 py-6 text-center text-xs text-slate-400">
                No compliance alerts in this scope.
              </p>
            ) : (
              <>
                <div className="mt-3 flex flex-wrap gap-2 text-[10px] font-semibold">
                  <span className="rounded-full border border-rose-300 bg-rose-50 px-2 py-0.5 text-rose-700 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-300">
                    Overdue {alerts.summary.overdue}
                  </span>
                  <span className="rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-amber-700 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
                    Due {alerts.summary.due}
                  </span>
                  <span className="rounded-full border border-slate-300 bg-slate-50 px-2 py-0.5 text-slate-700 dark:border-slate-700 dark:bg-slate-900/40 dark:text-slate-300">
                    Missing data {alerts.summary.missing}
                  </span>
                </div>
                <ul className="mt-3 divide-y divide-slate-100 text-xs dark:divide-slate-800">
                  {alerts.alerts.slice(0, 12).map((alert) => (
                    <li key={alert.id} className="flex flex-wrap items-start justify-between gap-2 py-2">
                      <div>
                        <p className="font-medium text-slate-700 dark:text-slate-200">
                          {alert.title} · {alert.employeeName} ({alert.employeeCode})
                        </p>
                        <p className={mutedText}>
                          {alert.branchName} · {alert.detail}
                        </p>
                      </div>
                      <div className="text-right">
                        <span
                          className={
                            alert.severity === 'OVERDUE'
                              ? 'rounded-full bg-rose-100 px-2 py-0.5 text-[10px] font-semibold text-rose-700 dark:bg-rose-950/50 dark:text-rose-300'
                              : alert.severity === 'DUE'
                                ? 'rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-700 dark:bg-amber-950/50 dark:text-amber-300'
                                : 'rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-semibold text-slate-600 dark:bg-slate-800 dark:text-slate-300'
                          }
                        >
                          {alert.severity === 'OVERDUE'
                            ? 'Overdue'
                            : alert.severity === 'DUE'
                              ? 'Due'
                              : 'Missing data'}
                        </span>
                        {alert.dueDateAD && (
                          <p className={`mt-1 ${mutedText}`}>
                            {alert.dueDateAD}
                            {typeof alert.daysRemaining === 'number' && alert.daysRemaining < 0
                              ? ` · ${Math.abs(alert.daysRemaining)} day${
                                  Math.abs(alert.daysRemaining) === 1 ? '' : 's'
                                } overdue`
                              : typeof alert.daysRemaining === 'number'
                                ? ` · in ${alert.daysRemaining} day${alert.daysRemaining === 1 ? '' : 's'}`
                                : ''}
                          </p>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
                {alerts.alerts.length > 12 && (
                  <p className={`mt-2 ${mutedText}`}>
                    Showing the first 12 of {alerts.alerts.length} alerts.
                  </p>
                )}
              </>
            )}
          </section>

          <section id="hr-jobs" className={panel} aria-label="Scheduled HR jobs">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-slate-800 dark:text-slate-100">
                  Scheduled HR jobs
                </h3>
                <p className={`mt-0.5 ${mutedText}`}>
                  Monthly leave accrual and year-end leave carry-forward. Re-running a completed
                  period is a safe no-op; failed attempts stay in the run log.
                </p>
              </div>
              <span className="text-[10px] text-slate-400">
                {jobs?.failureCount ?? 0} failed job{(jobs?.failureCount ?? 0) === 1 ? '' : 's'}
              </span>
            </div>
            {jobError && (
              <div className={`${errorBox} mt-3`} role="alert">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{jobError}</span>
              </div>
            )}
            {jobNotice && (
              <p
                role="status"
                className="mt-3 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-medium text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-300"
              >
                {jobNotice}
              </p>
            )}
            {!jobs || jobs.jobs.length === 0 ? (
              <p className="px-1 py-6 text-center text-xs text-slate-400">
                No scheduled HR jobs are available.
              </p>
            ) : (
              <div className="mt-3 space-y-3">
                {jobs.jobs.map((job) => (
                  <div
                    key={job.key}
                    className="rounded-xl border border-slate-100 bg-slate-50/60 p-3 dark:border-slate-800 dark:bg-slate-900/40"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <p className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                          {job.name}
                        </p>
                        <p className={`mt-0.5 ${mutedText}`}>
                          {job.description} · {job.schedule}
                        </p>
                      </div>
                      <span
                        className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
                          job.warning
                            ? 'border-rose-300 bg-rose-50 text-rose-700 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-300'
                            : job.lastRun
                              ? 'border-emerald-300 bg-emerald-50 text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300'
                              : 'border-slate-300 bg-slate-50 text-slate-600 dark:border-slate-700 dark:bg-slate-900/40 dark:text-slate-300'
                        }`}
                      >
                        {job.warning
                          ? 'Last run failed'
                          : job.lastRun
                            ? 'Last run succeeded'
                            : 'Not run yet'}
                      </span>
                    </div>
                    <div className="mt-2 flex flex-wrap items-end gap-2">
                      <label className="flex flex-col gap-1 text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                        Period ({job.periodFormat})
                        <input
                          type="text"
                          aria-label={`${job.name} period`}
                          value={jobPeriods[job.key] ?? job.suggestedPeriodKey}
                          onChange={(event) =>
                            setJobPeriods((prev) => ({ ...prev, [job.key]: event.target.value }))
                          }
                          className="w-32 rounded-lg border border-slate-300 bg-white px-2 py-1 text-xs font-normal normal-case tracking-normal text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                        />
                      </label>
                      <button
                        type="button"
                        aria-label={`Run ${job.name}`}
                        onClick={() => void runScheduledJob(job)}
                        disabled={!canManageJobs || jobBusyKey === job.key}
                        className="flex items-center gap-1.5 rounded-xl bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-slate-700 disabled:opacity-50 dark:bg-white dark:text-slate-900 dark:hover:bg-slate-200"
                      >
                        <Play className="h-3.5 w-3.5" />
                        {jobBusyKey === job.key
                          ? 'Running…'
                          : job.lastRun
                            ? 'Re-run job'
                            : 'Run job'}
                      </button>
                      {!canManageJobs && (
                        <span className={mutedText}>
                          HR attendance manage or payroll manage rights are needed to run jobs.
                        </span>
                      )}
                    </div>
                    {job.recentRuns.length > 0 ? (
                      <div className="mt-3 overflow-x-auto bg-white dark:bg-[#0f1218]">
                        <table className="w-full text-left text-xs">
                          <thead>
                            <tr className="border-b border-slate-100 text-[10px] uppercase tracking-wide text-slate-400 dark:border-slate-800">
                              <th className="px-1 py-2 font-semibold">Status</th>
                              <th className="px-1 py-2 font-semibold">Period</th>
                              <th className="px-1 py-2 font-semibold">Run time</th>
                              <th className="px-1 py-2 text-right font-semibold">Duration</th>
                              <th className="px-1 py-2 font-semibold">Summary / failure</th>
                            </tr>
                          </thead>
                          <tbody>
                            {job.recentRuns.map((run) => (
                              <tr
                                key={run.id}
                                className="border-b border-slate-100 last:border-0 dark:border-slate-800"
                              >
                                <td className="px-1 py-2">
                                  <span
                                    className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                                      run.status === 'FAILED'
                                        ? 'bg-rose-100 text-rose-700 dark:bg-rose-950/50 dark:text-rose-300'
                                        : 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300'
                                    }`}
                                  >
                                    {run.status}
                                  </span>
                                </td>
                                <td className="px-1 py-2 text-slate-600 dark:text-slate-300">
                                  {run.periodKey}
                                </td>
                                <td className="px-1 py-2 text-slate-500 dark:text-slate-400">
                                  {formatRunTime(run.createdAt)}
                                </td>
                                <td className="px-1 py-2 text-right text-slate-500 dark:text-slate-400">
                                  {run.durationMs} ms
                                </td>
                                <td
                                  className={`px-1 py-2 ${
                                    run.status === 'FAILED'
                                      ? 'text-rose-700 dark:text-rose-300'
                                      : 'text-slate-600 dark:text-slate-300'
                                  }`}
                                >
                                  {run.status === 'FAILED'
                                    ? run.errorMessage || 'The job failed without a message.'
                                    : run.summary || '—'}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : (
                      <p className={`mt-2 ${mutedText}`}>No runs recorded yet.</p>
                    )}
                  </div>
                ))}
              </div>
            )}
            <p className={`mt-3 ${mutedText}`}>
              Runs use the session branch scope. The run log is append-only, and only one successful
              run is accepted for each job, scope and period.
            </p>
          </section>

          <section id="hr-retention" className={panel} aria-label="Employee data retention">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-slate-800 dark:text-slate-100">
                  Employee data retention
                </h3>
                <p className={`mt-0.5 ${mutedText}`}>
                  Anonymise {retention?.policy.anonymiseAfterYears ?? 7} years after separation;
                  purge {retention?.policy.purgeAfterYears ?? 10} years after separation, and only
                  after anonymisation. Active staff are refused.
                </p>
              </div>
              <span className="text-[10px] text-slate-400">
                {retention?.rows.length ?? 0} exited employee
                {(retention?.rows.length ?? 0) === 1 ? '' : 's'}
              </span>
            </div>
            {retentionError && (
              <div className={`${errorBox} mt-3`} role="alert">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{retentionError}</span>
              </div>
            )}
            {retentionNotice && (
              <p
                role="status"
                className="mt-3 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-medium text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-300"
              >
                {retentionNotice}
              </p>
            )}
            {!retention || retention.rows.length === 0 ? (
              <p className="px-1 py-6 text-center text-xs text-slate-400">
                No exited employees are in the retention flow for this scope.
              </p>
            ) : (
              <div className="mt-3 overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-100 text-[10px] uppercase tracking-wide text-slate-400 dark:border-slate-800">
                      <th className="px-1 py-2 font-semibold">Employee</th>
                      <th className="px-1 py-2 font-semibold">Branch</th>
                      <th className="px-1 py-2 font-semibold">Separation</th>
                      <th className="px-1 py-2 font-semibold">Retain until</th>
                      <th className="px-1 py-2 font-semibold">Purge eligible from</th>
                      <th className="px-1 py-2 font-semibold">Status</th>
                      <th className="px-1 py-2 font-semibold">Confirm and act</th>
                    </tr>
                  </thead>
                  <tbody>
                    {retention.rows.map((row) => (
                      <tr
                        key={row.id}
                        className="border-b border-slate-100 align-top last:border-0 dark:border-slate-800"
                      >
                        <td className="px-1 py-2 text-slate-600 dark:text-slate-300">
                          <span className="font-medium">{row.name}</span>
                          <span className={`block font-mono ${mutedText}`}>{row.employeeCode}</span>
                        </td>
                        <td className="px-1 py-2 text-slate-600 dark:text-slate-300">
                          {row.branchName}
                        </td>
                        <td className="px-1 py-2 text-slate-600 dark:text-slate-300">
                          {row.separationDateAD || '—'}
                        </td>
                        <td className="px-1 py-2 text-slate-600 dark:text-slate-300">
                          {row.retentionUntilAD || '—'}
                        </td>
                        <td className="px-1 py-2 text-slate-600 dark:text-slate-300">
                          {row.purgeEligibleOnAD || '—'}
                        </td>
                        <td className="px-1 py-2">
                          <span
                            className={`inline-block rounded-full border px-2 py-0.5 text-[10px] font-semibold ${retentionStatusClass(row.status)}`}
                          >
                            {retentionStatusLabel(row.status)}
                          </span>
                        </td>
                        <td className="px-1 py-2">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <input
                              type="text"
                              aria-label={`Confirm employee code for ${row.employeeCode}`}
                              value={retentionCodes[row.id] ?? ''}
                              onChange={(event) =>
                                setRetentionCodes((prev) => ({
                                  ...prev,
                                  [row.id]: event.target.value,
                                }))
                              }
                              placeholder={`Type ${row.employeeCode}`}
                              className="w-32 rounded-lg border border-slate-300 bg-white px-2 py-1 text-xs text-slate-700 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200"
                            />
                            <button
                              type="button"
                              aria-label={`Anonymise ${row.employeeCode}`}
                              onClick={() => void actOnRetention(row, 'anonymise')}
                              disabled={
                                !canManageRetention ||
                                retentionBusy === `${row.id}:anonymise` ||
                                row.anonymised ||
                                row.purged
                              }
                              className="flex items-center gap-1 rounded-lg border border-amber-300 bg-amber-50 px-2 py-1 text-[10px] font-semibold text-amber-800 hover:bg-amber-100 disabled:opacity-50 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-300"
                            >
                              <ShieldCheck className="h-3.5 w-3.5" />
                              {retentionBusy === `${row.id}:anonymise`
                                ? 'Anonymising…'
                                : 'Anonymise'}
                            </button>
                            <button
                              type="button"
                              aria-label={`Purge ${row.employeeCode}`}
                              onClick={() => void actOnRetention(row, 'purge')}
                              disabled={
                                !canManageRetention ||
                                retentionBusy === `${row.id}:purge` ||
                                !row.anonymised ||
                                row.purged
                              }
                              className="flex items-center gap-1 rounded-lg border border-rose-300 bg-rose-50 px-2 py-1 text-[10px] font-semibold text-rose-700 hover:bg-rose-100 disabled:opacity-50 dark:border-rose-800 dark:bg-rose-950/30 dark:text-rose-300"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                              {retentionBusy === `${row.id}:purge` ? 'Purging…' : 'Purge'}
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <p className={`mt-3 ${mutedText}`}>
              Type the employee code to confirm each action. Anonymisation clears direct identifiers
              and personal files; purge removes remaining personal text and files. Payroll, leave
              and ledger history stay linked to the employee id. Actions use the session branch
              scope.
            </p>
            {!canManageRetention && (
              <p className={`mt-1 ${mutedText}`}>
                HR employee manage or payroll manage rights are needed to anonymise or purge records.
              </p>
            )}
          </section>

          <section className={panel} aria-label="Privacy access log">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-slate-800 dark:text-slate-100">
                  Sensitive access log
                </h3>
                <p className={`mt-0.5 ${mutedText}`}>
                  Reads of PAN, SSF, bank, salary or medical fields in your branch scope.
                </p>
              </div>
              <span className="text-[10px] text-slate-400">
                {accessLog?.rows.length ?? 0} event{accessLog?.rows.length === 1 ? '' : 's'}
              </span>
            </div>
            {!accessLog || accessLog.rows.length === 0 ? (
              <p className="px-1 py-6 text-center text-xs text-slate-400">
                No sensitive-field access is recorded in this scope.
              </p>
            ) : (
              <div className="mt-3 overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-100 text-[10px] uppercase tracking-wide text-slate-400 dark:border-slate-800">
                      <th className="px-1 py-2 font-semibold">When</th>
                      <th className="px-1 py-2 font-semibold">User</th>
                      <th className="px-1 py-2 font-semibold">Employee</th>
                      <th className="px-1 py-2 font-semibold">Fields</th>
                      <th className="px-1 py-2 font-semibold">Source</th>
                      <th className="px-1 py-2 font-semibold">Scope</th>
                    </tr>
                  </thead>
                  <tbody>
                    {accessLog.rows.map((row) => (
                      <tr key={row.id} className="border-b border-slate-100 last:border-0 dark:border-slate-800">
                        <td className="px-1 py-2 text-slate-500 dark:text-slate-400">
                          {row.accessedAt.slice(0, 19).replace('T', ' ')}
                        </td>
                        <td className="px-1 py-2 text-slate-600 dark:text-slate-300">
                          {row.userName || row.userEmail}
                        </td>
                        <td className="px-1 py-2 text-slate-600 dark:text-slate-300">
                          {row.employeeName || row.employeeCode || '—'}
                        </td>
                        <td className="px-1 py-2 text-slate-600 dark:text-slate-300">
                          {row.fields.join(', ')}
                        </td>
                        <td className="px-1 py-2 font-mono text-[10px] text-slate-500 dark:text-slate-400">
                          {row.source}
                        </td>
                        <td className="px-1 py-2 text-slate-600 dark:text-slate-300">{row.accessScope}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <p className={`mt-3 ${mutedText}`}>
              Rows are append-only. Sensitive-field reads and self-service exports record the
              signed-in user, employee, branch, field names and source.
            </p>
          </section>

          <section className={panel}>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-slate-800 dark:text-slate-100">
                  Headcount
                </h3>
                <p className={`mt-0.5 ${mutedText}`}>Current active employees by branch and department.</p>
              </div>
              <span className="text-[10px] text-slate-400">
                {report.headcount.total} active
              </span>
            </div>
            {report.headcount.total === 0 ? (
              <p className="px-1 py-6 text-center text-xs text-slate-400">
                No active employees in this reporting scope.
              </p>
            ) : (
              <div className="mt-3 grid gap-4 md:grid-cols-2">
                <div>
                  <p className={labelClass}>By branch</p>
                  <HeadcountTable rows={report.headcount.byBranch} />
                </div>
                <div>
                  <p className={labelClass}>By department</p>
                  <DepartmentTable rows={report.headcount.byDepartment} />
                </div>
              </div>
            )}
          </section>

          <section className={panel}>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-slate-800 dark:text-slate-100">
                  Attrition & separations
                </h3>
                <p className={`mt-0.5 ${mutedText}`}>Reporting period: {periodLabel}</p>
              </div>
              <span className="rounded-full border border-emerald-300 bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300">
                Stored separation dates
              </span>
            </div>
            <div className="mt-3 grid gap-2 text-xs sm:grid-cols-3">
              <div className="rounded-xl border border-slate-100 bg-slate-50/60 px-3 py-2 dark:border-slate-800 dark:bg-slate-900/40">
                <p className="text-[10px] uppercase tracking-wide text-slate-400">Separations</p>
                <p className="font-semibold text-slate-700 dark:text-slate-200">
                  {report.attrition.separations}
                </p>
              </div>
              <div className="rounded-xl border border-slate-100 bg-slate-50/60 px-3 py-2 dark:border-slate-800 dark:bg-slate-900/40">
                <p className="text-[10px] uppercase tracking-wide text-slate-400">Attrition rate</p>
                <p className="font-semibold text-slate-700 dark:text-slate-200">
                  {report.attrition.ratePercent === null
                    ? '—'
                    : `${formatDays(report.attrition.ratePercent)}%`}
                </p>
              </div>
              <div className="rounded-xl border border-slate-100 bg-slate-50/60 px-3 py-2 dark:border-slate-800 dark:bg-slate-900/40">
                <p className="text-[10px] uppercase tracking-wide text-slate-400">
                  Headcount at start
                </p>
                <p className="font-semibold text-slate-700 dark:text-slate-200">
                  {report.attrition.headcountAtStart}
                </p>
              </div>
            </div>
            {report.attrition.reason ? (
              <p className="mt-3 rounded-xl border border-amber-200 bg-amber-50/60 px-3 py-2 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/20 dark:text-amber-200">
                {report.attrition.reason}
              </p>
            ) : null}
            {report.attrition.byBranch.length === 0 ? (
              <p className="px-1 py-6 text-center text-xs text-slate-400">
                No employees are in this reporting scope.
              </p>
            ) : report.attrition.separations === 0 ? (
              <p className="px-1 py-6 text-center text-xs text-slate-400">
                No separations were recorded in this period.
              </p>
            ) : (
              <AttritionTable rows={report.attrition.byBranch} />
            )}
            <p className={`mt-3 ${mutedText}`}>
              Counts use only the stored separation date; current status and record-edit timestamps
              are never treated as exit dates. The rate is separations divided by the headcount at
              the start of the period.
            </p>
          </section>

          <section className={panel}>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-slate-800 dark:text-slate-100">
                  Leave liability
                </h3>
                <p className={`mt-0.5 ${mutedText}`}>
                  Balance year {report.leaveLiability.balanceYear} · active employees · days
                </p>
              </div>
              <span className="text-[10px] text-slate-400">
                {formatDays(report.leaveLiability.totalRemainingDays)} days remaining
              </span>
            </div>
            {report.leaveLiability.byLeaveType.length === 0 ? (
              <p className="px-1 py-6 text-center text-xs text-slate-400">
                No leave balances are configured for the current year.
              </p>
            ) : (
              <>
                <LeaveTable rows={report.leaveLiability.byLeaveType} />
                <div className="mt-3 grid gap-2 text-[10px] text-slate-400 sm:grid-cols-3">
                  <span>Entitled: {formatDays(report.leaveLiability.totalEntitlementDays)} days</span>
                  <span>Adjustments: {formatDays(report.leaveLiability.totalAdjustmentDays)} days</span>
                  <span>Approved used: {formatDays(report.leaveLiability.totalUsedDays)} days</span>
                </div>
              </>
            )}
            <p className={`mt-3 ${mutedText}`}>
              Leave figures are days, not a monetary value. Used days come from APPROVED requests in
              the displayed balance year; inactive employees are excluded.
            </p>
          </section>

          <section className={panel}>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-slate-800 dark:text-slate-100">
                  Payroll cost
                </h3>
                <p className={`mt-0.5 ${mutedText}`}>
                  Posted/paid run-line snapshots · {periodLabel}
                </p>
              </div>
              <span className="text-[10px] text-slate-400">
                {formatMoney(payroll.payrollCost.totals.totalCost)} cost ·{' '}
                {formatMoney(payroll.payrollCost.totals.gross)} gross +{' '}
                {formatMoney(payroll.payrollCost.totals.employerSsf)} employer SSF
              </span>
            </div>
            {payroll.payrollCost.totals.lineCount === 0 ? (
              <p className="px-1 py-6 text-center text-xs text-slate-400">
                No posted payroll runs in this reporting period.
              </p>
            ) : (
              <>
                <div className="mt-3 grid gap-4 xl:grid-cols-2">
                  <div className="min-w-0">
                    <p className={labelClass}>By branch</p>
                    <PayrollCostBranchTable rows={payroll.payrollCost.byBranch} />
                  </div>
                  <div className="min-w-0">
                    <p className={labelClass}>By pay period</p>
                    <PayrollCostPeriodTable rows={payroll.payrollCost.byPeriod} />
                  </div>
                </div>
                <div className="mt-3 grid gap-2 text-[10px] text-slate-400 sm:grid-cols-2 lg:grid-cols-5">
                  <span>Basic: {formatMoney(payroll.payrollCost.totals.basic)}</span>
                  <span>
                    Overtime: {formatMoney(payroll.payrollCost.totals.overtime)}
                  </span>
                  <span>
                    Employer SSF: {formatMoney(payroll.payrollCost.totals.employerSsf)}
                  </span>
                  <span>Net: {formatMoney(payroll.payrollCost.totals.net)}</span>
                  <span>Cost: {formatMoney(payroll.payrollCost.totals.totalCost)}</span>
                </div>
              </>
            )}
            <p className={`mt-3 ${mutedText}`}>
              Only POSTED/PAID payroll runs are included; drafts and approved runs are not committed
              payroll. Amounts are stored line snapshots, not re-derived from current salary structures.
            </p>
          </section>

          <section className={panel}>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-slate-800 dark:text-slate-100">
                  Overtime
                </h3>
                <p className={`mt-0.5 ${mutedText}`}>
                  Hours and paid amount on posted/paid runs · {periodLabel}
                </p>
              </div>
              <span className="text-[10px] text-slate-400">
                {formatDays(payroll.overtime.totals.overtimeHours)} hours
              </span>
            </div>
            {payroll.overtime.byEmployee.length === 0 ? (
              <p className="px-1 py-6 text-center text-xs text-slate-400">
                No overtime was recorded on posted payroll runs in this period.
              </p>
            ) : (
              <>
                <div className="mt-3 grid gap-4 md:grid-cols-2">
                  <div>
                    <p className={labelClass}>By branch</p>
                    <OvertimeBranchTable rows={payroll.overtime.byBranch} />
                  </div>
                  <div>
                    <p className={labelClass}>By department</p>
                    <OvertimeDepartmentTable rows={payroll.overtime.byDepartment} />
                  </div>
                </div>
                <p className={`mt-4 ${labelClass}`}>By employee</p>
                <OvertimeEmployeeTable rows={payroll.overtime.byEmployee} />
              </>
            )}
            <p className={`mt-3 ${mutedText}`}>
              Hours and pay come from the same payroll line snapshot. Department is the employee's
              current department; payroll lines snapshot employee name and code, not department.
            </p>
          </section>

          <section className={panel}>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-slate-800 dark:text-slate-100">
                  SSF payable reconciliation
                </h3>
                <p className={`mt-0.5 ${mutedText}`}>
                  Posted contributions vs the configured rates and the control account · {periodLabel}
                </p>
              </div>
              <span
                className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
                  payroll.ssf.matches === null
                    ? 'border-slate-200 bg-slate-50 text-slate-500 dark:border-slate-700 dark:bg-slate-800/60 dark:text-slate-400'
                    : payroll.ssf.matches
                      ? 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-300'
                      : 'border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-300'
                }`}
              >
                {payroll.ssf.matches === null
                  ? 'Not configured'
                  : payroll.ssf.matches
                    ? 'Reconciled'
                    : 'Needs review'}
              </span>
            </div>
            <div className="mt-3 grid gap-2 text-xs sm:grid-cols-2 lg:grid-cols-4">
              <div>
                <p className={labelClass}>Employee SSF</p>
                <p className="font-medium text-slate-700 dark:text-slate-200">
                  {formatMoney(payroll.ssf.employeeSsf)}
                </p>
              </div>
              <div>
                <p className={labelClass}>Employer SSF</p>
                <p className="font-medium text-slate-700 dark:text-slate-200">
                  {formatMoney(payroll.ssf.employerSsf)}
                </p>
              </div>
              <div>
                <p className={labelClass}>Payable (employee + employer)</p>
                <p className="font-medium text-slate-700 dark:text-slate-200">
                  {formatMoney(payroll.ssf.payable)}
                </p>
              </div>
              <div>
                <p className={labelClass}>Configured contribution</p>
                <p className="font-medium text-slate-700 dark:text-slate-200">
                  {formatMoney(payroll.ssf.configured)}
                </p>
              </div>
            </div>
            <div className="mt-3 grid gap-2 text-xs sm:grid-cols-3">
              <div>
                <p className={labelClass}>Control account</p>
                <p className="font-medium text-slate-700 dark:text-slate-200">
                  {payroll.ssf.controlAccount
                    ? `${payroll.ssf.controlAccount.code} ${payroll.ssf.controlAccount.name}`
                    : '—'}
                </p>
              </div>
              <div>
                <p className={labelClass}>Control balance</p>
                <p className="font-medium text-slate-700 dark:text-slate-200">
                  {payroll.ssf.controlBalance === null
                    ? '—'
                    : formatMoney(payroll.ssf.controlBalance)}
                </p>
              </div>
              <div>
                <p className={labelClass}>Difference</p>
                <p className="font-medium text-slate-700 dark:text-slate-200">
                  {payroll.ssf.difference === null
                    ? '—'
                    : formatMoney(payroll.ssf.difference)}
                </p>
              </div>
            </div>
            {payroll.ssf.byEmployee.length > 0 && (
              <>
                <p className={`mt-4 ${labelClass}`}>SSF payable by employee</p>
                <div className="bg-white dark:bg-[#0f1218] mt-2 overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="border-b border-slate-100 text-[10px] uppercase tracking-wide text-slate-400 dark:border-slate-800">
                        <th className="px-1 py-2 font-semibold">Employee</th>
                        <th className="px-1 py-2 font-semibold">Code</th>
                        <th className="px-1 py-2 text-right font-semibold">Employee SSF</th>
                        <th className="px-1 py-2 text-right font-semibold">Employer SSF</th>
                        <th className="px-1 py-2 text-right font-semibold">Payable</th>
                        <th className="px-1 py-2 text-right font-semibold">Configured</th>
                        <th className="px-1 py-2 text-right font-semibold">Control</th>
                        <th className="px-1 py-2 text-right font-semibold">Difference</th>
                      </tr>
                    </thead>
                    <tbody>
                      {payroll.ssf.byEmployee.map((row) => (
                        <tr
                          key={`${row.employeeId}-${row.branchId}`}
                          className="border-b border-slate-100 last:border-0 dark:border-slate-800"
                        >
                          <td className="px-1 py-2 text-slate-600 dark:text-slate-300">
                            {row.employeeName}
                            <span className="block text-[10px] text-slate-400">{row.branchName}</span>
                          </td>
                          <td className="px-1 py-2 font-mono text-slate-500 dark:text-slate-400">
                            {row.employeeCode}
                          </td>
                          <td className="px-1 py-2 text-right text-slate-600 dark:text-slate-300">
                            {formatMoney(row.employeeSsf)}
                          </td>
                          <td className="px-1 py-2 text-right text-slate-600 dark:text-slate-300">
                            {formatMoney(row.employerSsf)}
                          </td>
                          <td className="px-1 py-2 text-right text-slate-600 dark:text-slate-300">
                            {formatMoney(row.payable)}
                          </td>
                          <td className="px-1 py-2 text-right text-slate-600 dark:text-slate-300">
                            {formatMoney(row.configured)}
                          </td>
                          <td className="px-1 py-2 text-right text-slate-600 dark:text-slate-300">
                            {formatMoney(row.controlBalance)}
                          </td>
                          <td
                            className={`px-1 py-2 text-right font-semibold ${
                              row.matches
                                ? 'text-slate-700 dark:text-slate-200'
                                : 'text-amber-700 dark:text-amber-300'
                            }`}
                          >
                            {formatMoney(row.difference)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {payroll.ssf.unattributedControl !== null &&
                  payroll.ssf.unattributedControl !== 0 && (
                    <p className="mt-2 text-[10px] text-amber-700 dark:text-amber-300">
                      Unattributed control balance:{' '}
                      {formatMoney(payroll.ssf.unattributedControl)} — posted to SSF payable without
                      an employee party, so no row above claims it.
                    </p>
                  )}
              </>
            )}
            {payroll.ssf.reason && (
              <p className="mt-3 text-[10px] text-amber-700 dark:text-amber-300">{payroll.ssf.reason}</p>
            )}
            {payroll.ssf.rateNote && (
              <p className="mt-2 text-[10px] text-slate-500 dark:text-slate-400">
                {payroll.ssf.rateNote}
              </p>
            )}
            <p className={`mt-3 ${mutedText}`}>
              Employee and employer SSF are credited to SSF payable when a run is posted. The control
              balance is that account's credits less debits for POSTED journals in this period and branch
              scope; the configured contribution applies each run's own SSF rates to basic pay.
            </p>
          </section>

          <section className={panel}>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-slate-800 dark:text-slate-100">
                  SSF & TDS filing
                </h3>
                <p className={`mt-0.5 ${mutedText}`}>
                  Employee/employer SSF and TDS withheld per pay period
                </p>
              </div>
              <span className="text-[10px] text-slate-400">
                {formatMoney(payroll.statutory.totals.totalSsf)} total SSF
              </span>
            </div>
            {payroll.statutory.byPeriod.length === 0 ? (
              <p className="px-1 py-6 text-center text-xs text-slate-400">
                No SSF or TDS was withheld on posted payroll runs in this period.
              </p>
            ) : (
              <>
                <StatutoryTable rows={payroll.statutory.byPeriod} />
                <div className="mt-3 grid gap-2 text-[10px] text-slate-400 sm:grid-cols-3">
                  <span>
                    Employee SSF: {formatMoney(payroll.statutory.totals.employeeSsf)}
                  </span>
                  <span>
                    Employer SSF: {formatMoney(payroll.statutory.totals.employerSsf)}
                  </span>
                  <span>TDS withheld: {formatMoney(payroll.statutory.totals.tds)}</span>
                </div>
              </>
            )}
            <p className={`mt-3 ${mutedText}`}>
              Figures are the SSF and TDS columns stored on posted/paid payroll run lines. The
              employer SSF share is reported separately and is not deducted from employee net pay.
            </p>
          </section>
        </>
      )}
    </div>
  );
};

export default HrReports;
