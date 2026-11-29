/**
 * Asset lifecycle events (Phase 4) — the review queue and its custody writes.
 *
 * Every statement lives here, never in a controller (`check:no-inline-sql`).
 * The queue row is the intent; the apply statements are the only writers a
 * mobile action can reach, and they run after an approver's decision.
 */

/** Insert one staged event; a replay hits the unique idempotency key. */
export const ASSET_LIFECYCLE_INSERT_SQL = `
  INSERT INTO asset_lifecycle_events (
    event_type, review_kind, asset_id, device_serial, product_id, branch_id,
    work_order_id, customer_id, technician_id, from_location_kind, from_location_id,
    to_location_kind, to_location_id, occurred_on_ad, occurred_on_bs, quantity,
    unit_cost, prior_event_id, original_install_date_ad, original_install_date_bs,
    warranty_end_date_ad, warranty_end_date_bs,
    source, source_ref, idempotency_key, requested_by
  ) VALUES (
    $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
    $12, $13, $14, $15, $16, $17, $18, $19, $20, $21,
    $22, $23, $24, $25, $26
  )
  ON CONFLICT (idempotency_key) DO NOTHING
  RETURNING *`;

export const ASSET_LIFECYCLE_BY_KEY_SQL = `
  SELECT * FROM asset_lifecycle_events WHERE idempotency_key = $1`;

export const ASSET_LIFECYCLE_BY_ID_SQL = `
  SELECT e.*,
         fa.tag_number AS asset_tag_number,
         fa.name AS asset_name,
         c.customer_name AS customer_display_name,
         w.work_order_no AS work_order_no,
         b.name AS branch_name
    FROM asset_lifecycle_events e
    LEFT JOIN fixed_assets fa ON fa.id = e.asset_id
    LEFT JOIN customer_records c ON c.id = e.customer_id
    LEFT JOIN field_work_orders w ON w.id = e.work_order_id
    LEFT JOIN branches b ON b.id = e.branch_id
   WHERE e.id = $1`;

/** The decision row: locked so two approvers cannot apply one event twice. */
export const ASSET_LIFECYCLE_LOCK_SQL = `
  SELECT * FROM asset_lifecycle_events WHERE id = $1 FOR UPDATE`;

/**
 * The queue. Parameters, all nullable except the page window:
 *   $1 status, $2 review kind, $3 branch scope (null = every branch),
 *   $4 the review kinds this caller may action (never null; an empty array
 *   matches nothing, so a caller with no grant can never leak a row),
 *   $5 event type, $6 free-text search, $7 limit, $8 offset.
 *
 * `to_location_label` resolves custody the same way `v_serial_custody` does:
 * a branch/location id reads `locations.name`, a customer reads the customer
 * record, and an employee-held unit reads the employee name. The client never
 * guesses a label from an id.
 */
export const ASSET_LIFECYCLE_QUEUE_SQL = `
  SELECT e.*,
         fa.tag_number AS asset_tag_number,
         fa.name AS asset_name,
         c.customer_name AS customer_display_name,
         w.work_order_no AS work_order_no,
         b.name AS branch_name,
         CASE
           WHEN e.to_location_kind = 'CUSTOMER' THEN COALESCE(c.customer_name, to_loc.name)
           WHEN e.to_location_kind = 'EMPLOYEE' THEN to_emp.name
           ELSE to_loc.name
         END AS to_location_label,
         CASE
           WHEN e.from_location_kind = 'CUSTOMER' THEN c.customer_name
           WHEN e.from_location_kind = 'EMPLOYEE' THEN from_emp.name
           ELSE from_loc.name
         END AS from_location_label
    FROM asset_lifecycle_events e
    LEFT JOIN fixed_assets fa ON fa.id = e.asset_id
    LEFT JOIN customer_records c ON c.id = e.customer_id
    LEFT JOIN field_work_orders w ON w.id = e.work_order_id
    LEFT JOIN branches b ON b.id = e.branch_id
    LEFT JOIN locations to_loc ON to_loc.id = e.to_location_id
    LEFT JOIN locations from_loc ON from_loc.id = e.from_location_id
    LEFT JOIN employees to_emp ON to_emp.id = e.to_location_id
    LEFT JOIN employees from_emp ON from_emp.id = e.from_location_id
   WHERE ($1::text IS NULL OR e.status = $1)
     AND ($2::text IS NULL OR e.review_kind = $2)
     AND ($3::text[] IS NULL OR e.branch_id = ANY($3::text[]))
     AND e.review_kind = ANY($4::text[])
     AND ($5::text IS NULL OR e.event_type = $5)
     AND (
       $6::text IS NULL
       OR e.device_serial ILIKE '%' || $6 || '%'
       OR fa.tag_number ILIKE '%' || $6 || '%'
       OR fa.name ILIKE '%' || $6 || '%'
       OR e.requested_by ILIKE '%' || $6 || '%'
       OR c.customer_name ILIKE '%' || $6 || '%'
     )
   ORDER BY e.occurred_on_ad DESC, e.created_at DESC
   LIMIT $7 OFFSET $8`;

/** Total for the current list filters, so pagination matches the rows. */
export const ASSET_LIFECYCLE_QUEUE_COUNT_SQL = `
  SELECT count(*)::int AS total
    FROM asset_lifecycle_events e
    LEFT JOIN fixed_assets fa ON fa.id = e.asset_id
    LEFT JOIN customer_records c ON c.id = e.customer_id
   WHERE ($1::text IS NULL OR e.status = $1)
     AND ($2::text IS NULL OR e.review_kind = $2)
     AND ($3::text[] IS NULL OR e.branch_id = ANY($3::text[]))
     AND e.review_kind = ANY($4::text[])
     AND ($5::text IS NULL OR e.event_type = $5)
     AND (
       $6::text IS NULL
       OR e.device_serial ILIKE '%' || $6 || '%'
       OR fa.tag_number ILIKE '%' || $6 || '%'
       OR fa.name ILIKE '%' || $6 || '%'
       OR e.requested_by ILIKE '%' || $6 || '%'
       OR c.customer_name ILIKE '%' || $6 || '%'
     )`;

/**
 * The tab badge. Deliberately independent of the list filters: it counts every
 * PENDING_REVIEW row this caller can act on, in the same branch scope, so a
 * status/kind filter can never make the badge under-report work.
 */
export const ASSET_LIFECYCLE_QUEUE_COUNTS_SQL = `
  SELECT
    count(*) FILTER (WHERE e.review_kind = 'LIFECYCLE')::int AS lifecycle,
    count(*) FILTER (WHERE e.review_kind = 'CAPITALIZATION')::int AS capitalization,
    count(*)::int AS total
  FROM asset_lifecycle_events e
  WHERE e.status = 'PENDING_REVIEW'
    AND ($1::text[] IS NULL OR e.branch_id = ANY($1::text[]))
    AND e.review_kind = ANY($2::text[])`;

export const ASSET_LIFECYCLE_MARK_APPLIED_SQL = `
  UPDATE asset_lifecycle_events
     SET status = 'APPLIED',
         applied_at = now(),
         reviewed_by = $2,
         reviewed_at = now(),
         review_note = $3,
         last_error = NULL
   WHERE id = $1 AND status = 'PENDING_REVIEW'
  RETURNING *`;

export const ASSET_LIFECYCLE_MARK_REJECTED_SQL = `
  UPDATE asset_lifecycle_events
     SET status = 'REJECTED',
         reviewed_by = $2,
         reviewed_at = now(),
         rejection_reason = $3
   WHERE id = $1 AND status = 'PENDING_REVIEW'
  RETURNING *`;

export const ASSET_LIFECYCLE_RECORD_ERROR_SQL = `
  UPDATE asset_lifecycle_events SET last_error = $2 WHERE id = $1`;

/** The serial row every apply locks first. */
export const SERIAL_CUSTODY_LOCK_SQL = `
  SELECT device_serial, status, customer_id, customer_name, holder_employee_id, branch_id
    FROM serial_log
   WHERE lower(device_serial) = lower($1)
   FOR UPDATE`;

export const SERIAL_SET_CUSTOMER_SQL = `
  UPDATE serial_log
     SET status = 'CUSTOMER_ASSIGNED',
         customer_id = $2,
         customer_name = $3,
         holder_employee_id = NULL,
         location_kind = 'CUSTOMER',
         location_id = $2,
         installed_date_ad = $4,
         installed_date_bs = $5,
         updated_at = now()
   WHERE lower(device_serial) = lower($1)
     AND branch_id = $6`;

export const SERIAL_SET_STOCK_SQL = `
  UPDATE serial_log
     SET status = 'IN_STOCK',
         customer_id = NULL,
         customer_name = NULL,
         holder_employee_id = NULL,
         location_kind = 'BRANCH',
         location_id = $2,
         updated_at = now()
   WHERE lower(device_serial) = lower($1)
     AND branch_id = $3`;


export const SERIAL_SET_VENDOR_WARRANTY_SQL = `
  UPDATE serial_log
     SET vendor_warranty_expiry_ad = $2
   WHERE lower(device_serial) = lower($1)
     AND branch_id = $3`;

/** The asset a serial belongs to (a unit may have no asset row at all). */
export const ASSET_BY_SERIAL_SQL = `
  SELECT id, tag_number, status, branch_id, assigned_customer_id
    FROM fixed_assets
   WHERE lower(device_serial) = lower($1)
   ORDER BY created_at DESC
   LIMIT 1`;

/** Returning a unit to the shelf clears its customer/technician assignment. */
export const ASSET_CLEAR_ASSIGNMENT_SQL = `
  UPDATE fixed_assets
     SET status = 'ACTIVE',
         assigned_type = NULL,
         assigned_customer_id = NULL,
         assigned_customer_name = NULL,
         assigned_location_id = NULL,
         assigned_location_name = NULL,
         assigned_employee_id = NULL,
         assigned_employee_name = NULL,
         assigned_work_order_id = NULL,
         assignment_date_ad = NULL,
         assignment_date_bs = NULL
   WHERE id = $1
     AND status NOT IN ('DISPOSED', 'WRITTEN_OFF', 'VOIDED')
  RETURNING id`;

/** The seller window a swap must preserve for the customer. */
export const SELLER_COVERAGE_WINDOW_SQL = `
  SELECT to_char(start_date_ad, 'YYYY-MM-DD') AS start_date_ad,
         to_char(end_date_ad, 'YYYY-MM-DD') AS end_date_ad
    FROM warranty_coverages
   WHERE coverage_type = 'SELLER'
     AND is_current
     AND serial_number = $1
   LIMIT 1`;

/** The vendor term for the serial register's snapshot. */
export const VENDOR_WARRANTY_EXPIRY_SQL = `
  SELECT to_char(end_date_ad, 'YYYY-MM-DD') AS end_date_ad
    FROM warranty_coverages
   WHERE coverage_type = 'VENDOR'
     AND is_current
     AND serial_number = $1
   LIMIT 1`;

/** The register row: current custody, joined to both warranty sides. */
export const SERIAL_CUSTODY_BY_SERIAL_SQL = `
  SELECT * FROM v_serial_custody WHERE lower(device_serial) = lower($1) LIMIT 1`;

export const ASSET_CUSTODY_BY_ID_SQL = `
  SELECT fa.id AS asset_id,
         fa.tag_number,
         fa.name AS asset_name,
         fa.status AS asset_status,
         fa.branch_id,
         fa.assigned_type,
         fa.assigned_customer_id,
         fa.assigned_customer_name,
         fa.assigned_location_id,
         fa.assigned_employee_id,
         to_char(fa.assignment_date_ad, 'YYYY-MM-DD') AS assignment_date_ad,
         s.device_serial,
         s.status AS serial_status,
         s.location_kind,
         s.location_id,
         s.location_name,
         s.customer_id,
         s.customer_name,
         s.holder_employee_id,
         to_char(s.installed_date_ad, 'YYYY-MM-DD') AS installed_date_ad,
         s.installed_date_bs,
         to_char(s.vendor_warranty_expiry_ad, 'YYYY-MM-DD') AS vendor_warranty_expiry_ad,
         to_char(s.seller_warranty_expiry_ad, 'YYYY-MM-DD') AS seller_warranty_expiry_ad
    FROM fixed_assets fa
    LEFT JOIN v_serial_custody s ON lower(s.device_serial) = lower(fa.device_serial)
   WHERE fa.id = $1`;

/** One unit's custody history, newest first. */
export const ASSET_CUSTODY_TIMELINE_SQL = `
  SELECT id, event_type, review_kind, status, device_serial, asset_id,
         to_location_kind, to_location_id, customer_id, technician_id,
         to_char(occurred_on_ad, 'YYYY-MM-DD') AS occurred_on_ad,
         occurred_on_bs, source, source_ref, requested_by, reviewed_by,
         review_note, rejection_reason, applied_at, created_at
    FROM asset_lifecycle_events
   WHERE ($1::text IS NULL OR asset_id = $1)
     AND ($2::text IS NULL OR lower(device_serial) = lower($2))
   ORDER BY occurred_on_ad DESC, created_at DESC
   LIMIT 50`;

/**
 * The per-unit advisory lock an apply takes before touching registers. Two
 * events for one serial (an install and a return staged the same day) then
 * apply in the order an approver worked them instead of racing.
 */
export const ASSET_SERIAL_ADVISORY_LOCK_SQL = `
  SELECT pg_advisory_xact_lock(hashtext('asset_serial:' || lower($1)))`;
