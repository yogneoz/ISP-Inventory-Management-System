-- P2-5 attendance policy and regularization workflow.
-- Regularization requests record the corrected day and are reviewed by HR.
-- Approving one upserts the attendance row; only one PENDING request is
-- allowed per employee and date.
CREATE TABLE IF NOT EXISTS hr_attendance_regularizations (
    id VARCHAR(60) PRIMARY KEY,
    branch_id VARCHAR(50) NOT NULL REFERENCES branches(id) ON DELETE RESTRICT,
    employee_id VARCHAR(50) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    attendance_date_ad DATE NOT NULL,
    attendance_date_bs VARCHAR(20),
    requested_status VARCHAR(20) NOT NULL CHECK (requested_status IN ('PRESENT', 'ABSENT', 'LEAVE', 'HALF_DAY', 'HOLIDAY', 'WEEKEND')),
    requested_shift_id VARCHAR(50) REFERENCES hr_shifts(id) ON DELETE SET NULL,
    requested_check_in_time TIME,
    requested_check_out_time TIME,
    requested_overtime_hours NUMERIC(5, 2) NOT NULL DEFAULT 0 CHECK (requested_overtime_hours >= 0 AND requested_overtime_hours <= 24),
    reason VARCHAR(500) NOT NULL,
    status VARCHAR(12) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
    reviewed_by VARCHAR(150),
    reviewed_at TIMESTAMP WITH TIME ZONE,
    review_notes VARCHAR(500),
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    created_by VARCHAR(150),
    updated_by VARCHAR(150),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT hr_attendance_regularizations_review_shape
      CHECK ((status = 'PENDING' AND reviewed_by IS NULL AND reviewed_at IS NULL)
        OR (status <> 'PENDING' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_hr_attendance_regularizations_branch
  ON hr_attendance_regularizations(branch_id, status, attendance_date_ad DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_hr_attendance_regularizations_pending
  ON hr_attendance_regularizations(employee_id, attendance_date_ad)
  WHERE status = 'PENDING';
