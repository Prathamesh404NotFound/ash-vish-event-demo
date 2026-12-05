/**
 * Event Partner domain model, permissions and pure access-control helpers.
 *
 * Shared by server.ts (authoritative enforcement) and the partner console.
 * Everything here is side-effect free and operates on data the server has
 * already loaded through its own identity — no helper trusts client input.
 *
 * Access model
 * ------------
 *   Super Admin      → full access (admin API, no partner scoping)
 *   Event Partner    → only `partner.eventIds`
 *   Partner Sub-user → only `subUser.eventIds` (explicit) ∩ partner's events
 *                      and only the counters explicitly assigned to them
 *
 * A suspended partner blocks the partner *and* every sub-user. Removing an
 * event assignment immediately removes the event, its counters and their
 * bookings from every scope because scopes are derived from live records on
 * every request (nothing is cached in a token).
 */

export type PartnerStatus = 'active' | 'suspended';

export interface PartnerPermissions {
  /** Allow the partner to approve price adjustments at their counters. */
  canAdjustPricing: boolean;
  /** Allow the partner to refund / cancel paid bookings. */
  canRefund: boolean;
  /** Allow the partner (and scan-enabled sub-users) to validate passes. */
  canScanTickets: boolean;
}

export const DEFAULT_PARTNER_PERMISSIONS: PartnerPermissions = {
  canAdjustPricing: false,
  canRefund: false,
  canScanTickets: true,
};

export interface PartnerAccount {
  id: string;
  name: string;
  email: string;
  phone: string;
  organizationName: string;
  notes?: string;
  userId: string | null;
  status: PartnerStatus;
  eventIds: string[];
  permissions: PartnerPermissions;
  createdBy?: string;
  createdAt: string;
  updatedAt: string;
  suspendedAt?: string | null;
  /** Set when a Super Admin deletes the account; access is revoked, history kept. */
  archived?: boolean;
}

export interface CounterPermissions {
  createBookings: boolean;
  processPayments: boolean;
  scanTickets: boolean;
}

export const DEFAULT_COUNTER_PERMISSIONS: CounterPermissions = {
  createBookings: true,
  processPayments: true,
  scanTickets: false,
};

export const COUNTER_PAYMENT_METHODS = ['cash', 'upi', 'card', 'bank_transfer', 'other'] as const;

export interface PartnerCounter {
  id: string;
  partnerId: string;
  name: string;
  code: string;
  eventIds: string[];
  location: string;
  description: string;
  status: 'active' | 'inactive';
  paymentMethods: string[];
  permissions: CounterPermissions;
  operatorSubUserIds: string[];
  createdBy?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SubUserPermissions {
  viewEvent: boolean;
  accessCounter: boolean;
  createBookings: boolean;
  processPayments: boolean;
  viewOwnBookings: boolean;
  viewCounterSales: boolean;
  viewReports: boolean;
  scanTickets: boolean;
}

export const DEFAULT_SUB_USER_PERMISSIONS: SubUserPermissions = {
  viewEvent: true,
  accessCounter: true,
  createBookings: true,
  processPayments: true,
  viewOwnBookings: true,
  viewCounterSales: false,
  viewReports: false,
  scanTickets: false,
};

export const SUB_USER_PERMISSION_LABELS: Record<keyof SubUserPermissions, string> = {
  viewEvent: 'View assigned event',
  accessCounter: 'Access assigned ticket counter',
  createBookings: 'Create ticket bookings',
  processPayments: 'Process payments',
  viewOwnBookings: 'View own bookings',
  viewCounterSales: 'View counter sales',
  viewReports: 'View reports',
  scanTickets: 'Scan and validate tickets',
};

export interface PartnerSubUser {
  id: string;
  partnerId: string;
  name: string;
  email: string;
  phone: string;
  userId: string | null;
  status: 'active' | 'inactive';
  eventIds: string[];
  counterIds: string[];
  permissions: SubUserPermissions;
  createdBy?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PartnerContext {
  partnerId: string;
  kind: 'partner' | 'sub_user';
  uid: string;
  email: string;
  name: string;
  eventIds: string[];
  counterIds: string[];
  permissions: SubUserPermissions & PartnerPermissions;
  partner: PartnerAccount;
  subUserId?: string;
}

/* ------------------------------------------------------------------ */
/* Normalisation — RTDB returns arrays as numeric-keyed objects.       */
/* ------------------------------------------------------------------ */

export function asStringArray(value: unknown, limit = 500): string[] {
  const list = Array.isArray(value)
    ? value
    : value && typeof value === 'object'
      ? Object.values(value as Record<string, unknown>)
      : [];
  const out: string[] = [];
  for (const entry of list) {
    const s = typeof entry === 'string' ? entry.trim() : '';
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= limit) break;
  }
  return out;
}

function boolOr(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

export function normalizePartner(id: string, raw: any): PartnerAccount {
  return {
    id,
    name: String(raw?.name || '').slice(0, 120),
    email: String(raw?.email || '').toLowerCase().slice(0, 200),
    phone: String(raw?.phone || '').slice(0, 30),
    organizationName: String(raw?.organizationName || '').slice(0, 160),
    notes: String(raw?.notes || '').slice(0, 1000),
    userId: raw?.userId ? String(raw.userId) : null,
    status: raw?.status === 'suspended' ? 'suspended' : 'active',
    eventIds: asStringArray(raw?.eventIds),
    permissions: {
      canAdjustPricing: boolOr(raw?.permissions?.canAdjustPricing, DEFAULT_PARTNER_PERMISSIONS.canAdjustPricing),
      canRefund: boolOr(raw?.permissions?.canRefund, DEFAULT_PARTNER_PERMISSIONS.canRefund),
      canScanTickets: boolOr(raw?.permissions?.canScanTickets, DEFAULT_PARTNER_PERMISSIONS.canScanTickets),
    },
    createdBy: raw?.createdBy ? String(raw.createdBy) : undefined,
    createdAt: String(raw?.createdAt || ''),
    updatedAt: String(raw?.updatedAt || raw?.createdAt || ''),
    suspendedAt: raw?.suspendedAt || null,
    archived: raw?.archived === true,
  };
}

export function normalizePartnerCounter(id: string, raw: any): PartnerCounter {
  const status = raw?.status === 'inactive' ? 'inactive' : 'active';
  const methods = asStringArray(raw?.paymentMethods, 10).filter((m) =>
    (COUNTER_PAYMENT_METHODS as readonly string[]).includes(m)
  );
  return {
    id,
    partnerId: String(raw?.partnerId || ''),
    name: String(raw?.name || '').slice(0, 80),
    code: String(raw?.code || '').slice(0, 40),
    eventIds: asStringArray(raw?.eventIds, 50),
    location: String(raw?.location || '').slice(0, 200),
    description: String(raw?.description || '').slice(0, 500),
    status,
    paymentMethods: methods.length ? methods : ['cash', 'upi'],
    permissions: {
      createBookings: boolOr(raw?.permissions?.createBookings, DEFAULT_COUNTER_PERMISSIONS.createBookings),
      processPayments: boolOr(raw?.permissions?.processPayments, DEFAULT_COUNTER_PERMISSIONS.processPayments),
      scanTickets: boolOr(raw?.permissions?.scanTickets, DEFAULT_COUNTER_PERMISSIONS.scanTickets),
    },
    operatorSubUserIds: asStringArray(raw?.operatorSubUserIds),
    createdBy: raw?.createdBy ? String(raw.createdBy) : undefined,
    createdAt: String(raw?.createdAt || ''),
    updatedAt: String(raw?.updatedAt || raw?.createdAt || ''),
  };
}

export function normalizeSubUser(id: string, raw: any): PartnerSubUser {
  const perms = raw?.permissions || {};
  const permissions = { ...DEFAULT_SUB_USER_PERMISSIONS };
  for (const key of Object.keys(DEFAULT_SUB_USER_PERMISSIONS) as (keyof SubUserPermissions)[]) {
    permissions[key] = boolOr(perms[key], DEFAULT_SUB_USER_PERMISSIONS[key]);
  }
  return {
    id,
    partnerId: String(raw?.partnerId || ''),
    name: String(raw?.name || '').slice(0, 120),
    email: String(raw?.email || '').toLowerCase().slice(0, 200),
    phone: String(raw?.phone || '').slice(0, 30),
    userId: raw?.userId ? String(raw.userId) : null,
    status: raw?.status === 'inactive' ? 'inactive' : 'active',
    eventIds: asStringArray(raw?.eventIds, 50),
    counterIds: asStringArray(raw?.counterIds, 50),
    permissions,
    createdBy: raw?.createdBy ? String(raw.createdBy) : undefined,
    createdAt: String(raw?.createdAt || ''),
    updatedAt: String(raw?.updatedAt || raw?.createdAt || ''),
  };
}

/* ------------------------------------------------------------------ */
/* Scope resolution                                                    */
/* ------------------------------------------------------------------ */

/**
 * Events an identity may see. A partner sees its assignments; a sub-user
 * sees only its own explicitly assigned events, and never more than the
 * partner still owns.
 */
export function effectiveEventIds(partner: PartnerAccount, subUser?: PartnerSubUser | null): string[] {
  const partnerEvents = new Set(partner.eventIds);
  if (!subUser) return [...partnerEvents];
  return subUser.eventIds.filter((id) => partnerEvents.has(id));
}

/**
 * Counters an identity may see. A partner sees all of its own counters that
 * still belong to a currently assigned event; a sub-user sees only counters
 * explicitly assigned, owned by the partner, and on an event both still hold.
 */
export function effectiveCounterIds(
  partner: PartnerAccount,
  counters: PartnerCounter[],
  subUser?: PartnerSubUser | null
): string[] {
  const events = new Set(effectiveEventIds(partner, subUser));
  const assigned = subUser ? new Set(subUser.counterIds) : null;
  return counters
    .filter((c) => c.partnerId === partner.id)
    .filter((c) => (assigned ? assigned.has(c.id) : true))
    .filter((c) => c.eventIds.length > 0 && c.eventIds.every((e) => events.has(e)))
    .map((c) => c.id);
}

export function buildPartnerContext(
  partner: PartnerAccount,
  counters: PartnerCounter[],
  identity: { uid: string; email: string; subUser?: PartnerSubUser | null }
): PartnerContext {
  const subUser = identity.subUser || null;
  const perms = subUser ? subUser.permissions : DEFAULT_SUB_USER_PERMISSIONS;
  return {
    partnerId: partner.id,
    kind: subUser ? 'sub_user' : 'partner',
    uid: identity.uid,
    email: identity.email,
    name: subUser ? subUser.name : partner.name,
    eventIds: effectiveEventIds(partner, subUser),
    counterIds: effectiveCounterIds(partner, counters, subUser),
    permissions: {
      ...perms,
      ...(subUser
        ? {
            canAdjustPricing: false,
            canRefund: false,
            canScanTickets: partner.permissions.canScanTickets && subUser.permissions.scanTickets,
          }
        : partner.permissions),
    },
    partner,
    ...(subUser ? { subUserId: subUser.id } : {}),
  };
}

/**
 * Why a partner/sub-user may not use the console, or null when access is
 * allowed. Kept pure so the suspension rule is unit-testable and cannot drift
 * between the identity resolver and the dashboard.
 */
export function partnerAccessDenial(
  partner: PartnerAccount,
  subUser?: PartnerSubUser | null
): { status: number; error: string } | null {
  if (!partner || (partner as any).archived) {
    return { status: 403, error: 'No Event Partner account is linked to this sign-in.' };
  }
  if (partner.status !== 'active') {
    return { status: 403, error: 'This partner account is suspended. Access is disabled.' };
  }
  if (subUser) {
    if (subUser.partnerId !== partner.id) {
      return { status: 403, error: 'Partner account not found.' };
    }
    if (subUser.status !== 'active') {
      return {
        status: 403,
        error: 'Your partner account is inactive. Contact your partner administrator.',
      };
    }
  }
  return null;
}

export function canAccessEvent(ctx: PartnerContext, eventId: string): boolean {
  return !!eventId && ctx.eventIds.includes(eventId);
}

/**
 * Restrict raw tickets to one partner scope. A ticket is only visible when its
 * event AND its counter both belong to the partner; sub-users are further
 * limited to their own sales unless they may view counter sales.
 *
 * This is the single funnel used by the bookings, payments and reports APIs,
 * so a forged counterId from another partner can never match.
 */
export function scopePartnerTickets(
  tickets: Record<string, any>,
  scope: {
    eventIds: string[];
    counterIds: string[];
    kind: 'partner' | 'sub_user';
    subUserId?: string;
    permissions?: Partial<SubUserPermissions>;
  }
): PartnerBookingRow[] {
  const events = new Set(scope.eventIds);
  const counters = new Set(scope.counterIds);
  const rows: PartnerBookingRow[] = [];
  for (const [ticketId, raw] of Object.entries(tickets || {})) {
    const ticket = (raw || {}) as any;
    if (!events.has(String(ticket.eventId || ''))) continue;
    if (!counters.has(String(ticket.counterId || ''))) continue;
    const row = toPartnerBookingRow({ ...ticket, id: ticket.id || ticketId });
    if (scope.kind === 'sub_user' && !scope.permissions?.viewCounterSales && row.subUserId !== scope.subUserId) {
      continue;
    }
    rows.push(row);
  }
  return rows;
}

export function canAccessCounter(ctx: PartnerContext, counterId: string): boolean {
  if (!counterId) return false;
  if (!ctx.counterIds.includes(counterId)) return false;
  if (ctx.kind === 'sub_user' && !ctx.permissions.accessCounter) return false;
  return true;
}

export function hasPartnerPermission(
  ctx: PartnerContext,
  permission: keyof SubUserPermissions | keyof PartnerPermissions
): boolean {
  return Boolean((ctx.permissions as any)[permission]);
}

/* ------------------------------------------------------------------ */
/* Bookings, payments and reports                                      */
/* ------------------------------------------------------------------ */

export interface PartnerBookingRow {
  ticketId: string;
  bookingId: string;
  eventId: string;
  eventTitle: string;
  tierName: string;
  quantity: number;
  attendees?: string;
  attendeeName: string;
  attendeePhone: string;
  attendeeEmail: string;
  counterId: string;
  counterName: string;
  subUserId: string;
  subUserName: string;
  purchasedAt: string;
  paymentMethod: string;
  paymentStatus: string;
  transactionRef: string;
  status: string;
  totalPaid: number;
  amountDue: number;
}

export interface PartnerBookingFilters {
  eventId?: string;
  counterId?: string;
  subUserId?: string;
  tierName?: string;
  paymentMethod?: string;
  paymentStatus?: string;
  status?: string;
  dateFrom?: string;
  dateTo?: string;
  search?: string;
  includeCustomerDetails?: boolean;
}

function dayKey(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toISOString().slice(0, 10);
}

function monthKey(iso: string): string {
  const k = dayKey(iso);
  return k ? k.slice(0, 7) : '';
}

/**
 * Convert a raw RTDB ticket into a partner sales row. Rows are only built
 * from tickets the caller has already scoped to authorized counters.
 */
export function toPartnerBookingRow(ticket: any): PartnerBookingRow {
  const payments = Array.isArray(ticket?.payments)
    ? ticket.payments
    : ticket?.payments && typeof ticket.payments === 'object'
      ? Object.values(ticket.payments)
      : [];
  const items = Array.isArray(ticket?.items) ? ticket.items : [];
  const quantity = Number(ticket?.quantity) || 1;
  const totalPaid = Number(ticket?.totalPaid) || 0;
  return {
    ticketId: String(ticket?.id || ''),
    bookingId: String(ticket?.bookingId || ''),
    eventId: String(ticket?.eventId || ''),
    eventTitle: String(ticket?.eventTitle || 'Untitled Event'),
    tierName: String(ticket?.tierName || items.map((i: any) => i?.tierName).filter(Boolean).join(' + ') || 'General'),
    quantity,
    attendeeName: String(ticket?.attendeeName || ''),
    attendeePhone: String(ticket?.attendeePhone || ''),
    attendeeEmail: String(ticket?.attendeeEmail || ''),
    counterId: String(ticket?.counterId || ''),
    counterName: String(ticket?.counterName || ''),
    subUserId: String(ticket?.issuedBySubUserId || ''),
    subUserName: String(ticket?.issuedBySubUserName || ''),
    purchasedAt: String(ticket?.purchasedAt || ''),
    paymentMethod: String(ticket?.paymentMethod || (payments as any[])[0]?.method || 'unknown'),
    paymentStatus: String(ticket?.paymentStatus || 'paid'),
    transactionRef: String(ticket?.orderId || ticket?.bookingId || ticket?.id || ''),
    status: String(ticket?.status || 'valid'),
    totalPaid,
    amountDue: Number(ticket?.amountDue) || 0,
  };
}

export function bookingMatchesFilters(row: PartnerBookingRow, filters: PartnerBookingFilters): boolean {
  if (filters.eventId && row.eventId !== filters.eventId) return false;
  if (filters.counterId && row.counterId !== filters.counterId) return false;
  if (filters.subUserId && row.subUserId !== filters.subUserId) return false;
  if (filters.tierName && row.tierName !== filters.tierName) return false;
  if (filters.paymentMethod && row.paymentMethod !== filters.paymentMethod) return false;
  if (filters.paymentStatus && row.paymentStatus !== filters.paymentStatus) return false;
  if (filters.status && row.status !== filters.status) return false;
  if (filters.dateFrom) {
    const from = filters.dateFrom.length === 10 ? `${filters.dateFrom}T00:00:00.000Z` : filters.dateFrom;
    if (row.purchasedAt && row.purchasedAt < from) return false;
  }
  if (filters.dateTo) {
    const to = filters.dateTo.length === 10 ? `${filters.dateTo}T23:59:59.999Z` : filters.dateTo;
    if (row.purchasedAt && row.purchasedAt > to) return false;
  }
  if (filters.search) {
    const needle = filters.search.trim().toLowerCase();
    if (needle) {
      const hay = [
        row.ticketId,
        row.bookingId,
        row.eventTitle,
        row.attendeeName,
        row.attendeePhone,
        row.attendeeEmail,
        row.counterName,
        row.subUserName,
        row.transactionRef,
      ]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(needle)) return false;
    }
  }
  return true;
}

export interface PartnerReport {
  totalBookings: number;
  totalTickets: number;
  totalRevenue: number;
  pendingPayments: number;
  cancelledBookings: number;
  byEvent: { key: string; label: string; bookings: number; tickets: number; revenue: number }[];
  byCounter: { key: string; label: string; bookings: number; tickets: number; revenue: number }[];
  bySubUser: { key: string; label: string; bookings: number; tickets: number; revenue: number }[];
  byPaymentMethod: { key: string; label: string; bookings: number; tickets: number; revenue: number }[];
  daily: { date: string; bookings: number; tickets: number; revenue: number }[];
  monthly: { month: string; bookings: number; tickets: number; revenue: number }[];
}

function bump(
  map: Map<string, { label: string; bookings: number; tickets: number; revenue: number }>,
  key: string,
  label: string,
  row: PartnerBookingRow
) {
  if (!key) return;
  const current = map.get(key) || { label: label || key, bookings: 0, tickets: 0, revenue: 0 };
  current.bookings += 1;
  current.tickets += row.quantity;
  current.revenue += row.totalPaid;
  if (label) current.label = label;
  map.set(key, current);
}

function toList(map: Map<string, { label: string; bookings: number; tickets: number; revenue: number }>) {
  return [...map.entries()]
    .map(([key, v]) => ({ key, label: v.label, bookings: v.bookings, tickets: v.tickets, revenue: v.revenue }))
    .sort((a, b) => b.revenue - a.revenue);
}

/** Aggregate a already-scoped, already-filtered set of bookings. */
export function summarizePartnerBookings(rows: PartnerBookingRow[]): PartnerReport {
  const byEvent = new Map<string, { label: string; bookings: number; tickets: number; revenue: number }>();
  const byCounter = new Map<string, { label: string; bookings: number; tickets: number; revenue: number }>();
  const bySubUser = new Map<string, { label: string; bookings: number; tickets: number; revenue: number }>();
  const byPaymentMethod = new Map<string, { label: string; bookings: number; tickets: number; revenue: number }>();
  const daily = new Map<string, { label: string; bookings: number; tickets: number; revenue: number }>();
  const monthly = new Map<string, { label: string; bookings: number; tickets: number; revenue: number }>();

  let totalTickets = 0;
  let totalRevenue = 0;
  let pendingPayments = 0;
  let cancelledBookings = 0;

  for (const row of rows) {
    totalTickets += row.quantity;
    totalRevenue += row.totalPaid;
    if (row.paymentStatus !== 'paid' || row.amountDue > 0) pendingPayments += 1;
    if (row.status === 'cancelled' || row.status === 'void' || row.paymentStatus === 'refunded') cancelledBookings += 1;

    bump(byEvent, row.eventId, row.eventTitle, row);
    bump(byCounter, row.counterId, row.counterName, row);
    bump(bySubUser, row.subUserId, row.subUserName, row);
    bump(byPaymentMethod, row.paymentMethod, row.paymentMethod, row);
    bump(daily, dayKey(row.purchasedAt), dayKey(row.purchasedAt), row);
    bump(monthly, monthKey(row.purchasedAt), monthKey(row.purchasedAt), row);
  }

  return {
    totalBookings: rows.length,
    totalTickets,
    totalRevenue,
    pendingPayments,
    cancelledBookings,
    byEvent: toList(byEvent),
    byCounter: toList(byCounter),
    bySubUser: toList(bySubUser),
    byPaymentMethod: toList(byPaymentMethod),
    daily: [...daily.entries()]
      .map(([date, v]) => ({ date, bookings: v.bookings, tickets: v.tickets, revenue: v.revenue }))
      .sort((a, b) => a.date.localeCompare(b.date)),
    monthly: [...monthly.entries()]
      .map(([month, v]) => ({ month, bookings: v.bookings, tickets: v.tickets, revenue: v.revenue }))
      .sort((a, b) => a.month.localeCompare(b.month)),
  };
}

/** Strip customer contact fields when the viewer may not see them. */
export function redactBookingForViewer(row: PartnerBookingRow, includeCustomerDetails: boolean): PartnerBookingRow {
  if (includeCustomerDetails) return row;
  return { ...row, attendeePhone: '', attendeeEmail: '', attendeeName: row.attendeeName ? '••••' : '' };
}
