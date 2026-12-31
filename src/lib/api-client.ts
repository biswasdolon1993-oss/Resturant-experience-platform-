export const API_BASE_URL = (process.env.NEXT_PUBLIC_API_BASE_URL ?? 'http://localhost:4000').replace(/\/$/, '');

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export interface ApiRequestOptions extends Omit<RequestInit, 'body'> {
  readonly body?: unknown;
  readonly guestToken?: string;
  readonly staff?: boolean;
  readonly idempotencyKey?: string;
}

function csrfCookie(): string | null {
  if (typeof document === 'undefined') return null;
  const prefix = '__Host-staff_csrf=';
  const entry = document.cookie.split(';').map(value => value.trim()).find(value => value.startsWith(prefix));
  return entry ? entry.slice(prefix.length) : null;
}

export async function apiRequest<T>(path: string, options: ApiRequestOptions = {}): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body !== undefined) headers.set('Content-Type', 'application/json');
  if (options.guestToken) headers.set('Authorization', 'Bearer ' + options.guestToken);
  if (options.staff && options.method && options.method !== 'GET') {
    let csrf = csrfCookie();
    if (!csrf) {
      await apiRequest<{ csrfToken: string }>('/api/v1/staff/csrf', { staff: true });
      csrf = csrfCookie();
    }
    if (!csrf) throw new ApiError(403, 'CSRF_MISSING', 'Staff security token could not be initialized.');
    headers.set('X-CSRF-Token', csrf);
  }
  if (options.idempotencyKey) headers.set('Idempotency-Key', options.idempotencyKey);

  const response = await fetch(API_BASE_URL + path, {
    ...options,
    headers,
    credentials: options.staff ? 'include' : 'omit',
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    cache: 'no-store',
  });
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const value = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
    throw new ApiError(response.status, typeof value.code === 'string' ? value.code : 'REQUEST_FAILED',
      typeof value.message === 'string' ? value.message : 'The request could not be completed.');
  }
  return payload as T;
}

export async function initializeStaffCsrf(): Promise<void> {
  await apiRequest<{ csrfToken: string }>('/api/v1/staff/csrf', { staff: true });
}

export interface StaffContext {
  authenticated: true;
  accountId: string;
  tenantId: string;
  outletId: string;
  role: 'owner' | 'manager' | 'waiter' | 'kitchen';
  permissions: string[];
  shiftId: string | null;
  contextVersion: number;
}

export interface GuestSession {
  token: string;
  expiresAt: string;
  serviceUnitId: string;
  serviceUnitSessionId: string;
}

export interface MenuResponse {
  categories: Array<{ categoryId: string; name: string; sortOrder: number }>;
  items: Array<{
    itemId: string;
    categoryId: string;
    name: string;
    description: string;
    basePriceMinorUnits: number;
    customizationGroups: Array<{
      groupId: string;
      name: string;
      required: boolean;
      minSelections: number;
      maxSelections: number;
      options: Array<{ optionId: string; name: string; priceDeltaMinorUnits: number }>;
    }>;
  }>;
}

export interface GuestOrder {
  orderId: string;
  serviceUnitId: string;
  status: string;
  version: number;
  subtotalMinorUnits: number;
  customerInstructions: string;
  lines: Array<{
    lineId: string;
    quantity: number;
    unitPriceMinorUnits: number;
    lineTotalMinorUnits: number;
    customerInstructions: string;
    status: string;
    item: { itemId: string; name: string; description: string; customizations: Array<{ groupId: string; name: string; options: string[]; priceDeltaMinorUnits: number }> };
  }>;
  createdAt: string;
  updatedAt: string;
  submittedAt: string | null;
}

export function formatMoney(minorUnits: number): string {
  return new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2 })
    .format(minorUnits / 100);
}
