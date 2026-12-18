/**
 * SQL for the post-exit employee retention flow.
 *
 * Anonymisation clears direct identifiers and personal files on the employee
 * row while keeping the employee id, code and payroll/leave/ledger records for
 * statutory and accounting retention. Purge removes any remaining personal
 * text/files after the longer retention window and marks the row.
 */
export const HR_RETENTION_COLUMNS = `e.id,
  e.employee_code AS "employeeCode",
  e.name,
  e.branch_id AS "branchId",
  b.name AS "branchName",
  e.separation_date_ad::text AS "separationDateAD",
  e.anonymised_at AS "anonymisedAt",
  e.anonymised_by AS "anonymisedBy",
  e.purged_at AS "purgedAt",
  e.purged_by AS "purgedBy",
  e.is_active AS "isActive"`;

export const HR_RETENTION_LIST_SQL = `SELECT ${HR_RETENTION_COLUMNS}
FROM employees e
JOIN branches b ON b.id = e.branch_id
WHERE e.is_active = FALSE
  AND e.separation_date_ad IS NOT NULL
  AND ($1::varchar[] IS NULL OR e.branch_id = ANY($1::varchar[]))
ORDER BY e.separation_date_ad ASC, e.employee_code ASC
LIMIT 1000`;

export const HR_RETENTION_LOCK_SQL = `SELECT ${HR_RETENTION_COLUMNS}
FROM employees e
JOIN branches b ON b.id = e.branch_id
WHERE e.id = $1
FOR UPDATE OF e`;

export const HR_RETENTION_ANONYMISE_SQL = `UPDATE employees SET
  name = 'Anonymised Employee ' || employee_code,
  user_id = NULL,
  department = NULL,
  designation = NULL,
  pan_number = NULL,
  ssf_number = NULL,
  bank_account = NULL,
  bank_name = NULL,
  date_of_birth_ad = NULL,
  address = NULL,
  personal_contact = NULL,
  emergency_contact_person = NULL,
  emergency_contact_number = NULL,
  internal_email = NULL,
  personal_email = NULL,
  father_name = NULL,
  grandfather_name = NULL,
  permanent_address = NULL,
  local_address = NULL,
  emergency_contact_address = NULL,
  emergency_contact_relation = NULL,
  blood_group = NULL,
  medical_conditions = NULL,
  medical_details = NULL,
  accident_details = NULL,
  case_details = NULL,
  declaration_date_ad = NULL,
  declaration_name = NULL,
  profile_photo = NULL,
  monthly_salary = NULL,
  reporting_manager_id = NULL,
  anonymised_at = CURRENT_TIMESTAMP,
  anonymised_by = $2,
  updated_by = $2,
  updated_at = CURRENT_TIMESTAMP
WHERE id = $1
  AND is_active = FALSE
  AND anonymised_at IS NULL
RETURNING id`;

export const HR_RETENTION_MARK_PURGED_SQL = `UPDATE employees SET
  purged_at = CURRENT_TIMESTAMP,
  purged_by = $2,
  updated_by = $2,
  updated_at = CURRENT_TIMESTAMP
WHERE id = $1
  AND is_active = FALSE
  AND anonymised_at IS NOT NULL
  AND purged_at IS NULL
RETURNING id`;

export const HR_RETENTION_DELETE_DOCUMENTS_SQL = `DELETE FROM hr_employee_documents WHERE employee_id = $1`;
export const HR_RETENTION_DELETE_FAMILY_SQL = `DELETE FROM hr_employee_family_members WHERE employee_id = $1`;
export const HR_RETENTION_DELETE_EXPERIENCE_SQL = `DELETE FROM hr_employee_experience WHERE employee_id = $1`;
export const HR_RETENTION_DELETE_QUALIFICATIONS_SQL = `DELETE FROM hr_employee_qualifications WHERE employee_id = $1`;
export const HR_RETENTION_DELETE_REFERENCES_SQL = `DELETE FROM hr_employee_references WHERE employee_id = $1`;

export const HR_RETENTION_DELETE_PROFILE_SQLS = [
  HR_RETENTION_DELETE_DOCUMENTS_SQL,
  HR_RETENTION_DELETE_FAMILY_SQL,
  HR_RETENTION_DELETE_EXPERIENCE_SQL,
  HR_RETENTION_DELETE_QUALIFICATIONS_SQL,
  HR_RETENTION_DELETE_REFERENCES_SQL,
];

export const HR_RETENTION_SCRUB_BENEFITS_SQL = `UPDATE hr_employee_benefits SET
  provider = NULL, policy_number = NULL, notes = NULL, updated_at = CURRENT_TIMESTAMP
WHERE employee_id = $1`;
export const HR_RETENTION_SCRUB_EXPENSES_SQL = `UPDATE hr_expense_claims SET
  ticket_code = NULL, description = '', decision_note = NULL
WHERE employee_id = $1`;
export const HR_RETENTION_SCRUB_LEAVE_SQL = `UPDATE hr_leave_requests SET
  reason = NULL, decision_note = NULL, updated_at = CURRENT_TIMESTAMP
WHERE employee_id = $1`;
export const HR_RETENTION_SCRUB_LOANS_SQL = `UPDATE hr_employee_loans SET
  notes = NULL, updated_at = CURRENT_TIMESTAMP
WHERE employee_id = $1`;
export const HR_RETENTION_SCRUB_SETTLEMENTS_SQL = `UPDATE hr_final_settlements SET
  notes = NULL, updated_at = CURRENT_TIMESTAMP
WHERE employee_id = $1`;

export const HR_RETENTION_SCRUB_SQLS = [
  HR_RETENTION_SCRUB_BENEFITS_SQL,
  HR_RETENTION_SCRUB_EXPENSES_SQL,
  HR_RETENTION_SCRUB_LEAVE_SQL,
  HR_RETENTION_SCRUB_LOANS_SQL,
  HR_RETENTION_SCRUB_SETTLEMENTS_SQL,
];
