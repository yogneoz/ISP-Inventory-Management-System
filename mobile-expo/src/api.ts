/**
 * Thin client for the portal's documented mobile contract (`docs/contracts/mobile-v1.md`).
 *
 * Every call here is a route the server already serves under `/api/v1` and the
 * contract-parity gate pins — this app invents no endpoint, and it never talks
 * to the database. The base URL is the portal on the LAN; set
 * `EXPO_PUBLIC_API_BASE` (see `.env.example`) to point at it.
 */
import type { SyncPushResponse } from './offlineQueue';

const API_BASE = (process.env.EXPO_PUBLIC_API_BASE || 'http://10.10.2.50:3000').replace(/\/+$/, '');

export const apiBase = API_BASE;

/**
 * The device binding the contract names.
 *
 * The server admits the device a password login names and then refuses a login
 * that names a device bound to another employee (`403 This device is bound to
 * another employee`). A single hard-coded id would therefore lock this phone to
 * whoever signed in first — unusable for a demo that switches accounts on one
 * handset. The id is derived from the account instead: stable across launches
 * for that account (a punch and a claim keep the same device), distinct per
 * account, and still one device per person as the contract intends.
 */
const deviceSlug = (email: string) =>
  email.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

export const deviceIdFor = (email: string) => `expo-workplace-${deviceSlug(email)}`;

let activeDeviceId = 'expo-workplace-anonymous';

/** The device the signed-in account is using. */
export const deviceId = () => activeDeviceId;

export class ApiError extends Error {
  status: number;
  code: string | null;
  constructor(message: string, status: number, code: string | null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function call<T>(
  path: string,
  options: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}
): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  Object.assign(headers, options.headers || {});

  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      method: options.method || (options.body === undefined ? 'GET' : 'POST'),
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
  } catch {
    throw new ApiError(
      `Cannot reach the portal at ${API_BASE}. Same Wi-Fi as the PC, and the server on port 3000?`,
      0,
      'NETWORK'
    );
  }

  let payload: any = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    throw new ApiError(
      String(payload?.message || `Request failed (${response.status}).`),
      response.status,
      typeof payload?.code === 'string' ? payload.code : null
    );
  }
  return payload as T;
}

export interface WorkOrder {
  id: string;
  workOrderNo: string;
  kind: string;
  status: string;
  customerId: string;
  customerName: string | null;
  scheduledDateAD: string;
  notes: string | null;
  rowVersion: number;
}

export interface EvidenceRow {
  id?: string;
  evidenceId?: string;
  workOrderId?: string;
  kind: 'PHOTO' | 'SIGNATURE';
  contentType: string;
  byteSize: number;
  sha256: string;
  caption: string | null;
  capturedAt: string;
}

export interface Holding {
  productId: string;
  productName: string;
  sku: string;
  quantity: number;
  updatedAt: string;
}

/**
 * A whole serialised unit held as a fixed asset — the other half of the van.
 * Field for field what `MOBILE_VAN_ASSETS_SQL` sends; the work order carries the
 * customer the unit was dispatched for.
 */
export interface CustodyAsset {
  assetId: string;
  tagNumber: string;
  productName: string;
  deviceSerial: string | null;
  workOrderId: string | null;
  workOrderNo: string | null;
  customerId: string | null;
  customerName: string | null;
  scheduledDateAD: string | null;
}

/** What the closing route installed at the visit's customer. */
export interface InstalledAsset {
  assetId: string;
  tagNumber: string;
  deviceSerial: string;
  customerName: string;
  warrantyStartDateAD: string;
}

export interface LoginResult {
  accessToken: string;
  refreshToken: string;
  expiresInSeconds: number;
  userId: string;
  email: string;
  role: string;
  employeeId: string;
  employeeName?: string;
  branchCode?: string;
  branchScope?: string;
  workplaceCapabilities?: string[];
}

export interface AttendanceRecord {
  id: string;
  attendanceDateAD: string;
  attendanceDateBS: string | null;
  shiftName: string | null;
  status: string;
  checkInTime: string | null;
  checkOutTime: string | null;
  overtimeHours: number;
  notes: string | null;
}

export interface AttendancePayload {
  windowStartAD: string;
  windowEndAD: string;
  windowDays: number;
  summary: {
    totalDays: number;
    presentDays: number;
    absentDays: number;
    leaveDays: number;
    halfDays: number;
    overtimeHours: number;
  };
  records: AttendanceRecord[];
}

export interface LeaveBalance {
  id: string;
  leaveTypeId: string;
  leaveTypeCode: string;
  leaveTypeName: string;
  entitlementDays: number;
  usedDays: number;
  remainingDays: number;
}

export interface LeaveRequest {
  id: string;
  requestNo: string;
  leaveTypeName: string;
  startDateAD: string;
  endDateAD: string;
  daysCount: number;
  reason: string | null;
  status: string;
}

export interface ApprovalsPayload {
  claims: any[];
  punches: any[];
  delegations: any[];
  counts: { claims: number; punches: number };
}

export interface BootstrapPayload {
  serverTimeEpochMs: number;
  workplaceCapabilities: string[];
  punchState: string;
  shiftWindow: string;
  unreadNotices: number;
  pendingApprovals: number;
  vanLocation: string | null;
  needsAttention: number;
  announcements: {
    id: string;
    title: string;
    summary: string;
    category: string;
    publishedAt: string;
    isUrgent: boolean;
  }[];
  geofence: { configured: boolean; latitude: number; longitude: number; radiusMeters: number } | null;
  todayAttendance: { checkInTime: string | null; checkOutTime: string | null; status: string } | null;
}

// The mobile contract names the session token `accessToken` (the web login
// calls it `token`); the app keeps the contract's word.
export const login = (email: string, password: string) => {
  activeDeviceId = deviceIdFor(email);
  return call<LoginResult>('/api/v1/auth/login', {
    body: { email, password, deviceId: activeDeviceId },
  });
};

export const logout = (token: string, refreshToken: string) =>
  call<{ loggedOut: boolean }>('/api/v1/auth/logout', { token, body: { refreshToken } });

export const syncPush = (
  token: string,
  actions: Array<{ clientId: string; kind: 'PUNCH' | 'CLAIM' | 'WORK_ORDER_COMPLETE'; idempotencyKey: string; payload: Record<string, any> }>
) =>
  call<SyncPushResponse>('/api/v1/sync/push', {
    token,
    body: { deviceId: activeDeviceId, actions },
  });

export const registerDevice = (token: string, appVersion: string) =>
  call<{ registered: boolean; deviceId: string; boundAt: string }>('/api/v1/devices/register', {
    token,
    body: { deviceId: activeDeviceId, platform: 'android', appVersion, idempotencyKey: `device-${activeDeviceId}` },
  });

export const profile = (token: string) => call<any>('/api/v1/profile', { token });

export const workplaceBootstrap = (token: string) =>
  call<BootstrapPayload>('/api/v1/workplace/bootstrap', { token });

export const jobs = (token: string) => call<{ jobs: WorkOrder[]; count: number }>('/api/v1/workplace/jobs', { token });

export const stock = (token: string) =>
  call<{ vanLocation: string | null; holdings: Holding[]; assets: CustodyAsset[]; count: number }>(
    '/api/v1/workplace/stock',
    { token }
  );

export const evidenceFor = (token: string, jobId: string) =>
  call<{ workOrderId: string; evidence: EvidenceRow[]; count: number }>(
    `/api/v1/workplace/jobs/${encodeURIComponent(jobId)}/evidence`,
    { token }
  );

export const uploadEvidence = (
  token: string,
  jobId: string,
  input: { kind: 'PHOTO' | 'SIGNATURE'; contentType: string; dataBase64: string; caption?: string }
) =>
  call<EvidenceRow & { evidenceId: string; inserted: boolean; count: number }>(
    `/api/v1/workplace/jobs/${encodeURIComponent(jobId)}/evidence`,
    {
      token,
      body: {
        kind: input.kind,
        contentType: input.contentType,
        dataBase64: input.dataBase64,
        caption: input.caption || '',
        capturedAtEpochMs: Date.now(),
      },
    }
  );

/** One visit closes through its `baseVersion`, so a second phone cannot overwrite. */
export const completeJobPayload = (
  jobId: string,
  input: { baseVersion: number; notes: string; serialUsed?: string; consumedSerials?: string[] }
) => ({
  baseVersion: input.baseVersion,
  notes: input.notes,
  serialUsed: input.serialUsed || undefined,
  consumedSerials: input.consumedSerials?.length ? input.consumedSerials : undefined,
  idempotencyKey: `complete-${jobId}-${input.baseVersion}`,
});

export const completeJobPayloadSend = (
  token: string,
  jobId: string,
  payload: ReturnType<typeof completeJobPayload>
) =>
  call<{
    workOrderId: string;
    resultStatus: string;
    message: string;
    baseVersion: number;
    installedAssets?: InstalledAsset[];
  }>(`/api/v1/workplace/jobs/${encodeURIComponent(jobId)}/complete`, {
    token,
    body: payload,
  });

export const attendance = (token: string) => call<AttendancePayload>('/api/v1/attendance', { token });

export const leaves = (token: string) =>
  call<{ balances: LeaveBalance[]; requests: LeaveRequest[] }>('/api/v1/leaves', { token });

export const requestLeave = (
  token: string,
  input: { leaveTypeId: string; startDateAD: string; endDateAD: string; reason?: string }
) => call<LeaveRequest>('/api/v1/leaves/requests', { token, body: input });

export const cancelLeave = (token: string, id: string) =>
  call<LeaveRequest>(`/api/v1/leaves/requests/${encodeURIComponent(id)}/cancel`, { token, body: {} });

export const reviewLeave = (token: string, id: string, approve: boolean, note?: string) =>
  call<LeaveRequest>(`/api/v1/leaves/requests/${encodeURIComponent(id)}/review`, {
    token,
    body: { approve, note: note || undefined },
  });

export const approvals = (token: string) => call<ApprovalsPayload>('/api/v1/workplace/approvals', { token });

export const decideApproval = (
  token: string,
  kind: 'EXPENSE_CLAIM' | 'PUNCH',
  id: string,
  approve: boolean,
  note?: string
) =>
  call<any>(`/api/v1/workplace/approvals/${kind}/${encodeURIComponent(id)}`, {
    token,
    body: { approve, note: note || undefined },
  });

export const claimPayload = (
  input: { category: string; amount: number; description: string; ticketCode?: string; receiptAttached?: boolean },
  now = Date.now()
) => ({
  claimId: `hr-claim-${now}`,
  category: input.category,
  amount: input.amount,
  currency: 'NPR',
  ticketCode: input.ticketCode || undefined,
  description: input.description,
  receiptAttached: Boolean(input.receiptAttached),
  idempotencyKey: `claim-${activeDeviceId}-${now}`,
});

export const submitClaimPayload = (token: string, payload: ReturnType<typeof claimPayload>) =>
  call<any>('/api/v1/workplace/claims', { token, body: payload });

export const claimById = (token: string, id: string) =>
  call<any>(`/api/v1/workplace/claims/${encodeURIComponent(id)}`, { token });

/** One geofenced punch. The server judges the fence; the app never decides. */
export const punchPayload = (
  input: { action: 'CLOCK_IN' | 'CLOCK_OUT'; attendanceDateAD: string; latitude: number; longitude: number; accuracyMeters?: number },
  now = Date.now()
) => ({
  action: input.action,
  attendanceDateAd: input.attendanceDateAD,
  latitude: input.latitude,
  longitude: input.longitude,
  accuracyMeters: input.accuracyMeters,
  deviceId: activeDeviceId,
  deviceTimeEpochMs: now,
  idempotencyKey: `punch-${activeDeviceId}-${input.action}-${input.attendanceDateAD}-${now}`,
});

export const punchPayloadSend = (token: string, payload: ReturnType<typeof punchPayload>) =>
  call<any>('/api/v1/workplace/attendance/punch', { token, body: payload });

export const reAuth = (token: string, password: string) =>
  call<{ reAuthToken: string; expiresInSeconds: number }>('/api/v1/auth/re-auth', {
    token,
    body: { password },
  });

export const payslips = (token: string, reAuthToken: string) =>
  call<{ payslips: any[] }>('/api/v1/payslips', { token, headers: { 'x-reauth-token': reAuthToken } });

export const documents = (token: string, reAuthToken: string) =>
  call<{ summary: any; documents: any[] }>('/api/v1/documents', { token, headers: { 'x-reauth-token': reAuthToken } });

export const sensitiveProfile = (token: string, reAuthToken: string) =>
  call<any>('/api/v1/hr/me/sensitive', { token, headers: { 'x-reauth-token': reAuthToken } });

export const updateContact = (
  token: string,
  input: { phone: string; emergencyContactName: string; emergencyContactPhone: string }
) =>
  call<any>('/api/v1/employees/me/contact', { token, method: 'PUT', body: input });
