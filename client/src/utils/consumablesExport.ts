/**
 * CSV projection of the consumables issue register.
 *
 * The register is paged and reads ONE resolved window, so a file built from
 * the rows on screen would publish one page as the whole filtered population;
 * callers pass the unpaged `all=1` read of the same window. Every row names
 * the window it read, like the other §8 registers, so a spreadsheet reader
 * sees which days the file covers and that its status is read as of the last
 * of them.
 */
import type { StockOperation } from '../types';
import type { CSVColumn } from './exportUtils';

export interface ConsumableExportRow {
  referenceNumber: string;
  dateAD: string;
  dateBS: string;
  branchId: string;
  technician: string;
  workOrder: string;
  itemCount: number;
  totalValue: StockOperation['totalValue'];
  status: string;
  reason: string;
  /** The resolved window the export read; every row of one file names it. */
  window: string;
}

/** One CSV row per issue, with the status as the window's last day read it. */
export function buildConsumablesExportRows(
  rows: StockOperation[],
  windowLabel = ''
): ConsumableExportRow[] {
  return (rows || []).map((op) => ({
    referenceNumber: op.referenceNumber,
    dateAD: op.dateAD,
    dateBS: op.dateBS,
    branchId: op.branchId,
    technician: op.technicianName || '',
    workOrder: op.workOrderRef || '',
    itemCount: (op.items || []).length,
    totalValue: op.totalValue,
    status: op.status || 'LOGGED',
    reason: op.reason,
    window: windowLabel,
  }));
}

export function consumablesExportColumns(): CSVColumn<ConsumableExportRow>[] {
  return [
    { key: 'referenceNumber', label: 'Reference #' },
    { key: 'dateAD', label: 'Date (AD)' },
    { key: 'dateBS', label: 'Date (BS)' },
    { key: 'branchId', label: 'Branch' },
    { key: 'technician', label: 'Field Technician' },
    { key: 'workOrder', label: 'Work Order' },
    { key: 'itemCount', label: 'Line Items' },
    { key: 'totalValue', label: 'Total Value (NPR)' },
    { key: 'status', label: 'Status' },
    { key: 'reason', label: 'Remarks / Reason' },
    { key: 'window', label: 'Window' },
  ];
}
