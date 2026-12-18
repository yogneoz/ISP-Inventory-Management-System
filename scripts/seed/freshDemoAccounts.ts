/**
 * Fresh demo accounts for the HR onboarding and User Access workflow test.
 *
 * `npm run seed:fresh-demo -- --yes` first runs the canonical wipe + seed, then this
 * module removes every old demo login, keeps only the break-glass Super Admin
 * as an unlinked system account, and creates one active employee for each
 * staff role with a working login linked to that employee record. Each login
 * starts in the requested role with the shared demo password so the HR and
 * User Access workflow can be exercised immediately.
 */
import crypto from 'node:crypto';
import { BRANCHES } from './verificationDataset';
import { HR_DESIGNATIONS } from './hrOrgCatalogue';
import { insertRows, type Row } from './fixtureUtils';
import { applyOnboardingRoleWorkplaceFixtures } from './freshDemoWorkplace';

/** Bcrypt-compatible-with-the-server scrypt format: scrypt$<salt>$<hex>. */
function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  return `scrypt$${salt}$${crypto.scryptSync(password, salt, 64).toString('hex')}`;
}

export const FRESH_DEMO_PASSWORD = 'Demo@123';

export const FRESH_DEMO_SEED = 'seed:fresh-demo';
export const FRESH_DEMO_SUPER_ADMIN_EMAIL = 'superadmin@example.com';

export interface OnboardingRoleEmployee {
  role: string;
  roleLabel: string;
  id: string;
  userId: string;
  code: string;
  name: string;
  branchId: string;
  designation: string;
  designationCode: string;
  email: string;
  salary: number;
}

export const ONBOARDING_ROLE_EMPLOYEES: OnboardingRoleEmployee[] = [
  { role: 'INVENTORY_MANAGER', roleLabel: 'Manager', id: 'demo-role-emp-01', userId: 'usr-role-01', code: 'EMP-R01', name: 'Rohan Shrestha', branchId: 'BR-KTM', designation: 'Inventory & Warehouse Manager', designationCode: 'DES-28', email: 'onboard.manager@example.com', salary: 95_000 },
  { role: 'BRANCH_MANAGER', roleLabel: 'Branch Manager', id: 'demo-role-emp-02', userId: 'usr-role-02', code: 'EMP-R02', name: 'Sneha Koirala', branchId: 'BR-KTM', designation: 'Branch Manager', designationCode: 'DES-34', email: 'onboard.branch.manager@example.com', salary: 82_000 },
  { role: 'FRONT_DESK', roleLabel: 'Front Desk', id: 'demo-role-emp-03', userId: 'usr-role-03', code: 'EMP-R03', name: 'Bina Maharjan', branchId: 'BR-KTM', designation: 'Front Desk Associate', designationCode: 'DES-40', email: 'onboard.frontdesk@example.com', salary: 42_000 },
  { role: 'ACCOUNTANT', roleLabel: 'Accountant', id: 'demo-role-emp-04', userId: 'usr-role-04', code: 'EMP-R04', name: 'Dipak Poudel', branchId: 'BR-KTM', designation: 'Accountant', designationCode: 'DES-27', email: 'onboard.accountant@example.com', salary: 65_000 },
  { role: 'HEAD_OFFICE_ADMIN', roleLabel: 'Sub Super Admin', id: 'demo-role-emp-05', userId: 'usr-role-05', code: 'EMP-R05', name: 'Prabin Giri', branchId: 'BR-KTM', designation: 'Admin & Finance Manager', designationCode: 'DES-24', email: 'onboard.subadmin@example.com', salary: 115_000 },
  { role: 'HR_MANAGER', roleLabel: 'HR Manager', id: 'demo-role-emp-06', userId: 'usr-role-06', code: 'EMP-R06', name: 'Laxmi Tamang', branchId: 'BR-KTM', designation: 'HR Manager', designationCode: 'DES-31', email: 'onboard.hr.manager@example.com', salary: 115_000 },
  { role: 'HR_OFFICER', roleLabel: 'HR Officer', id: 'demo-role-emp-07', userId: 'usr-role-07', code: 'EMP-R07', name: 'Suresh Bista', branchId: 'BR-KTM', designation: 'HR & Payroll Officer', designationCode: 'DES-32', email: 'onboard.hr.officer@example.com', salary: 46_500 },
  { role: 'PROCUREMENT_OFFICER', roleLabel: 'Procurement Officer', id: 'demo-role-emp-08', userId: 'usr-role-08', code: 'EMP-R08', name: 'Anita Thapa', branchId: 'BR-PKR', designation: 'Procurement & Logistics Officer', designationCode: 'DES-26', email: 'onboard.procurement@example.com', salary: 60_000 },
  { role: 'FIELD_TECHNICIAN', roleLabel: 'Field Technician', id: 'demo-role-emp-09', userId: 'usr-role-09', code: 'EMP-R09', name: 'Kiran Chaudhary', branchId: 'BR-DHN', designation: 'Fiber Technician', designationCode: 'DES-14', email: 'onboard.technician@example.com', salary: 55_000 },
  { role: 'AUDITOR', roleLabel: 'Auditor', id: 'demo-role-emp-10', userId: 'usr-role-10', code: 'EMP-R10', name: 'Rita Sharma', branchId: 'BR-KTM', designation: 'Internal Auditor & Compliance Officer', designationCode: 'DES-41', email: 'onboard.auditor@example.com', salary: 75_000 },
  { role: 'HR_SELF_SERVICE', roleLabel: 'HR Self Service', id: 'demo-role-emp-11', userId: 'usr-role-11', code: 'EMP-R11', name: 'Nabin Karki', branchId: 'BR-BTL', designation: 'Customer Support Associate', designationCode: 'DES-39', email: 'onboard.selfservice@example.com', salary: 45_000 },
];

export interface FreshDemoAccountsResult {
  removedUsers: number;
  seededUsers: number;
  seededEmployees: number;
  roles: string[];
  workplace: Record<string, number>;
}

/**
 * Remove every old demo login except the break-glass Super Admin, deactivate
 * the old fixture employees, then insert one active employee per staff role
 * with its own linked login row (same demo password). The employee record and
 * its login point at each other, so the HR form and User Access screen both
 * show the real staff account.
 */
export async function replaceUsersWithOnboardingEmployees(client: any): Promise<FreshDemoAccountsResult> {
  await client.query('UPDATE employees SET user_id = NULL WHERE user_id IS NOT NULL');
  const deleted = await client.query('DELETE FROM users WHERE email <> $1', [FRESH_DEMO_SUPER_ADMIN_EMAIL]);
  const roleEmployeeIds = ONBOARDING_ROLE_EMPLOYEES.map((employee) => employee.id);
  await client.query(
    'UPDATE employees SET is_active = FALSE, updated_by = $2 WHERE NOT (id = ANY($1::text[]))',
    [roleEmployeeIds, FRESH_DEMO_SEED]
  );

  const branchName = (id: string) => BRANCHES.find((branch) => branch.id === id)?.name ?? id;
  const userRows = ONBOARDING_ROLE_EMPLOYEES.map((employee) => ({
    id: employee.userId,
    email: employee.email,
    password: hashPassword(FRESH_DEMO_PASSWORD),
    name: employee.name,
    role: employee.role,
    branch_id: employee.branchId,
    allowed_branch_ids: [employee.branchId],
    status: 'active',
    can_switch_user: false,
    is_demo: true,
    must_change_password: false,
  }));
  await insertRows(client, 'users', [
    'id', 'email', 'password', 'name', 'role', 'branch_id', 'allowed_branch_ids',
    'status', 'can_switch_user', 'is_demo', 'must_change_password',
  ], userRows);

  const rows: Row[] = ONBOARDING_ROLE_EMPLOYEES.map((employee, index) => {
    const designation = HR_DESIGNATIONS.find((item) => item.name === employee.designation);
    if (!designation) {
      throw new Error(`fresh demo: unknown designation ${employee.designation} for ${employee.roleLabel}`);
    }
    return {
      id: employee.id,
      employee_code: employee.code,
      name: employee.name,
      branch_id: employee.branchId,
      department: designation.department,
      designation: designation.name,
      designation_code: designation.code,
      pan_number: `100200${String(index + 1).padStart(3, '0')}`,
      ssf_number: `SSF-R${String(index + 1).padStart(2, '0')}`,
      bank_account: `0123456790${String(index + 1).padStart(2, '0')}`,
      bank_name: 'Nabil Bank',
      is_active: true,
      is_demo: true,
      created_by: FRESH_DEMO_SEED,
      updated_by: FRESH_DEMO_SEED,
      employment_type: 'FULL_TIME',
      joining_date_ad: '2026-07-17',
      date_of_birth_ad: '1993-01-01',
      contract_expiry_ad: '2027-07-16',
      work_station: branchName(employee.branchId),
      address: 'Kathmandu, Nepal',
      personal_contact: `98010010${String(index + 1).padStart(2, '0')}`,
      emergency_contact_person: 'Demo Family Contact',
      emergency_contact_number: `98020010${String(index + 1).padStart(2, '0')}`,
      internal_email: employee.email,
      personal_email: employee.email,
      monthly_salary: employee.salary,
      ssf_eligible: true,
      user_id: employee.userId,
    };
  });

  await insertRows(client, 'employees', [
    'id', 'employee_code', 'name', 'branch_id', 'department', 'designation', 'designation_code',
    'pan_number', 'ssf_number', 'bank_account', 'bank_name', 'is_active', 'is_demo', 'created_by',
    'updated_by', 'employment_type', 'joining_date_ad', 'date_of_birth_ad', 'contract_expiry_ad',
    'work_station', 'address', 'personal_contact', 'emergency_contact_person',
    'emergency_contact_number', 'internal_email', 'personal_email', 'monthly_salary',
    'ssf_eligible', 'user_id',
  ], rows);

  // Resolve the catalogue ids exactly like the canonical HR fixture does, so
  // the employee shows in the Org Masters employee panel and headcounts.
  await client.query(`UPDATE employees e SET department_id = (
    SELECT m.id FROM hr_org_masters m
    WHERE m.kind = 'DEPARTMENT' AND lower(btrim(m.name)) = lower(btrim(e.department))
    ORDER BY m.id LIMIT 1)
    WHERE e.department_id IS NULL AND e.department IS NOT NULL`);
  await client.query(`UPDATE employees e SET designation_id = (
    SELECT m.id FROM hr_org_masters m
    WHERE m.kind = 'DESIGNATION'
      AND (lower(btrim(m.name)) = lower(btrim(e.designation))
        OR (m.code IS NOT NULL AND e.designation_code IS NOT NULL
          AND lower(btrim(m.code)) = lower(btrim(e.designation_code))))
    ORDER BY (lower(btrim(m.name)) = lower(btrim(e.designation))) DESC, m.id LIMIT 1)
    WHERE e.designation_id IS NULL AND (e.designation IS NOT NULL OR e.designation_code IS NOT NULL)`);
  await client.query(`UPDATE employees e SET workstation_id = (
    SELECT m.id FROM hr_org_masters m
    WHERE m.kind = 'WORK_STATION' AND lower(btrim(m.name)) = lower(btrim(e.work_station))
    ORDER BY m.id LIMIT 1)
    WHERE e.workstation_id IS NULL AND e.work_station IS NOT NULL`);

  const workplace = await applyOnboardingRoleWorkplaceFixtures(client, ONBOARDING_ROLE_EMPLOYEES);

  return {
    removedUsers: deleted.rowCount || 0,
    seededUsers: userRows.length,
    seededEmployees: rows.length,
    roles: ONBOARDING_ROLE_EMPLOYEES.map((employee) => employee.roleLabel),
    workplace,
  };
}
