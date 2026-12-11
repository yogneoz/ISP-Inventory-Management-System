/**
 * Serial Log Register — what one movement row says about the device in use.
 *
 * The register's history is one entry per movement: `status`, `sourceType`,
 * `dateAD`, an optional `notes`, and now an optional `by`. The customer, the
 * POP/network site and the deployment remarks are NOT on the entry — they are
 * attributes of the deployment that put the unit in service, held once on the
 * register row.
 *
 * This module decides which entries are allowed to show them. A purchase or a
 * shelf move must never claim a customer, so the rule lives in one place and
 * the register and its tests read the same one.
 */
import type { SerialLog, SerialLogEntry } from '../types';

export interface SerialLogEventUse {
  /** The customer this movement put the unit with. */
  customer?: string;
  /** The POP/network site this movement put the unit at. */
  popLocationName?: string;
  /** What the operator wrote when the unit went out (deployment only). */
  remarks?: string;
  /** Who performed the movement, when the register recorded it. */
  by?: string;
}

// A deployment writes the ASSET status into the history entry
// (ASSIGNED_TO_LOCATION / ASSIGNED_TO_CUSTOMER) while serial_log itself holds
// POP_LOCATION_ASSIGNED / CUSTOMER_ASSIGNED — both spell the same movement.
const CUSTOMER_STATUSES = new Set(['CUSTOMER_ASSIGNED', 'SOLD', 'ASSIGNED_TO_CUSTOMER']);
const CUSTOMER_SOURCES = new Set(['CUSTOMER_ASSIGN', 'SALE']);
const POP_STATUSES = new Set(['POP_LOCATION_ASSIGNED', 'ASSIGNED_TO_LOCATION']);
const DEPLOYMENT_SOURCES = new Set(['FIXED_ASSET', 'CUSTOMER_ASSIGN']);

function text(value: unknown): string | undefined {
  const trimmed = String(value ?? '').trim();
  return trimmed || undefined;
}

function statusOf(event: SerialLogEntry): string {
  return String(event?.status || '').trim().toUpperCase();
}

function sourceOf(event: SerialLogEntry): string {
  return String(event?.sourceType || '').trim().toUpperCase();
}

/** True when this movement handed the unit to a customer (assignment or sale). */
export function eventPutUnitWithCustomer(event: SerialLogEntry): boolean {
  return CUSTOMER_STATUSES.has(statusOf(event)) || CUSTOMER_SOURCES.has(sourceOf(event));
}

/** True when this movement installed the unit at a POP/network site. */
export function eventPutUnitAtPop(event: SerialLogEntry): boolean {
  return POP_STATUSES.has(statusOf(event));
}

/** True when this movement is a deployment (the event that carries remarks). */
export function eventIsDeployment(event: SerialLogEntry): boolean {
  return (
    DEPLOYMENT_SOURCES.has(sourceOf(event)) ||
    CUSTOMER_STATUSES.has(statusOf(event)) ||
    POP_STATUSES.has(statusOf(event))
  );
}

/**
 * The customer / POP / remarks / actor one movement row may show.
 *
 * Every value is optional: an entry that did not put the unit in service, or a
 * register row with no deployment behind it, renders nothing extra.
 */
export function serialLogEventUse(
  event: SerialLogEntry,
  device: Pick<SerialLog, 'customerName' | 'popLocationName' | 'remarks'>
): SerialLogEventUse {
  return {
    customer: eventPutUnitWithCustomer(event) ? text(device?.customerName) : undefined,
    popLocationName: eventPutUnitAtPop(event) ? text(device?.popLocationName) : undefined,
    remarks: eventIsDeployment(event) ? text(device?.remarks) : undefined,
    by: text(event?.by),
  };
}
