/**
 * Event Partner isolation regression suite.
 *
 * These are the mandatory security cases for the partner subsystem, asserted
 * against the exact pure functions server.ts uses to build every partner
 * scope. Because scopes are recomputed from live records on each request (no
 * token-embedded scope, no cached decision), proving the helpers is proving
 * the enforcement path for bookings, payments and reports.
 *
 * Run: npm run test:partner-rbac
 */
import assert from 'node:assert/strict';
import {
  buildPartnerContext,
  canAccessCounter,
  canAccessEvent,
  effectiveCounterIds,
  effectiveEventIds,
  normalizePartner,
  normalizePartnerCounter,
  normalizeSubUser,
  partnerAccessDenial,
  redactBookingForViewer,
  scopePartnerTickets,
  summarizePartnerBookings,
  DEFAULT_SUB_USER_PERMISSIONS,
  type PartnerAccount,
  type PartnerCounter,
  type PartnerSubUser,
} from '../src/lib/partner';

let passed = 0;
const results: string[] = [];
function test(name: string, fn: () => void) {
  try {
    fn();
    passed += 1;
    results.push(`  ✓ ${name}`);
  } catch (err: any) {
    results.push(`  ✗ ${name}\n      ${err?.message || err}`);
    console.error(results.join('\n'));
    console.error(`\nPartner RBAC suite FAILED at: ${name}`);
    process.exit(1);
  }
}

const now = new Date().toISOString();

/* ----------------------------- fixtures ----------------------------- */

const partnerA: PartnerAccount = normalizePartner('partnerA', {
  name: 'Alpha Live',
  email: 'alpha@example.com',
  userId: 'uidA',
  status: 'active',
  eventIds: ['evtA1', 'evtA2'],
  createdAt: now,
});
const partnerB: PartnerAccount = normalizePartner('partnerB', {
  name: 'Beta Live',
  email: 'beta@example.com',
  userId: 'uidB',
  status: 'active',
  eventIds: ['evtB1'],
  createdAt: now,
});
const suspendedPartner: PartnerAccount = normalizePartner('partnerS', {
  name: 'Suspended Co',
  email: 'suspended@example.com',
  userId: 'uidS',
  status: 'suspended',
  eventIds: ['evtA1'],
  createdAt: now,
});

const counters: PartnerCounter[] = [
  normalizePartnerCounter('counterA1', {
    partnerId: 'partnerA', name: 'Alpha Gate', code: 'AG-1', eventIds: ['evtA1'], status: 'active', createdAt: now,
  }),
  normalizePartnerCounter('counterA2', {
    partnerId: 'partnerA', name: 'Alpha Stand', code: 'AS-2', eventIds: ['evtA2'], status: 'active', createdAt: now,
  }),
  // Stale counter: still owned by A but bound to an event A no longer has.
  normalizePartnerCounter('counterAStale', {
    partnerId: 'partnerA', name: 'Old Counter', code: 'OLD', eventIds: ['evtB1'], status: 'active', createdAt: now,
  }),
  normalizePartnerCounter('counterB1', {
    partnerId: 'partnerB', name: 'Beta Gate', code: 'BG-1', eventIds: ['evtB1'], status: 'active', createdAt: now,
  }),
];

const subUserA: PartnerSubUser = normalizeSubUser('subA', {
  partnerId: 'partnerA',
  name: 'Aarav Operator',
  email: 'aarav@example.com',
  userId: 'uidSubA',
  status: 'active',
  eventIds: ['evtA1'],
  counterIds: ['counterA1', 'counterB1'], // includes a foreign counter on purpose
  permissions: DEFAULT_SUB_USER_PERMISSIONS,
  createdAt: now,
});

const ctxPartnerA = buildPartnerContext(partnerA, counters, { uid: 'uidA', email: 'alpha@example.com' });
const ctxPartnerB = buildPartnerContext(partnerB, counters, { uid: 'uidB', email: 'beta@example.com' });
const ctxSubA = buildPartnerContext(partnerA, counters, { uid: 'uidSubA', email: 'aarav@example.com', subUser: subUserA });

/* ----------------------------- tickets ------------------------------ */

const tickets = {
  tA1: {
    id: 'tA1', eventId: 'evtA1', counterId: 'counterA1', issuedBySubUserId: 'subA',
    eventTitle: 'Alpha Night', tierName: 'VIP', quantity: 2, totalPaid: 4000, paymentStatus: 'paid',
    paymentMethod: 'cash', purchasedAt: now, status: 'valid', attendeeName: 'Riya', attendeePhone: '9999999999',
  },
  tA2other: {
    id: 'tA2other', eventId: 'evtA1', counterId: 'counterA1', issuedBySubUserId: 'subOther',
    eventTitle: 'Alpha Night', tierName: 'GA', quantity: 1, totalPaid: 800, paymentStatus: 'pending',
    amountDue: 800, paymentMethod: 'upi', purchasedAt: now, status: 'valid', attendeeName: 'Kabir',
  },
  tB1: {
    id: 'tB1', eventId: 'evtB1', counterId: 'counterB1', issuedBySubUserId: 'subB',
    eventTitle: 'Beta Night', tierName: 'VIP', quantity: 3, totalPaid: 9000, paymentStatus: 'paid',
    paymentMethod: 'card', purchasedAt: now, status: 'valid', attendeeName: 'Meera',
  },
  // Ticket on A's event but sold at B's counter — must never leak to A.
  tCross: {
    id: 'tCross', eventId: 'evtA1', counterId: 'counterB1', issuedBySubUserId: 'subB',
    eventTitle: 'Alpha Night', tierName: 'VIP', quantity: 1, totalPaid: 2000, paymentStatus: 'paid',
    paymentMethod: 'cash', purchasedAt: now, status: 'valid', attendeeName: 'Zoya',
  },
};

/* ------------------------------ tests ------------------------------- */

test('Partner A cannot view Partner B events', () => {
  assert.deepEqual([...ctxPartnerA.eventIds].sort(), ['evtA1', 'evtA2']);
  assert.equal(canAccessEvent(ctxPartnerA, 'evtB1'), false);
  assert.equal(ctxPartnerA.eventIds.includes('evtB1'), false);
});

test('Partner A cannot access an unassigned event by ID (direct URL/API)', () => {
  assert.equal(canAccessEvent(ctxPartnerA, 'evtUnknown'), false);
  assert.equal(canAccessEvent(ctxPartnerA, ''), false);
  assert.equal(canAccessEvent(ctxPartnerB, 'evtA1'), false);
});

test('Partner A cannot access Partner B counters', () => {
  assert.deepEqual([...ctxPartnerA.counterIds].sort(), ['counterA1', 'counterA2']);
  assert.equal(canAccessCounter(ctxPartnerA, 'counterB1'), false);
});

test('A counter bound only to an unassigned event is out of scope', () => {
  assert.equal(ctxPartnerA.counterIds.includes('counterAStale'), false);
  assert.equal(canAccessCounter(ctxPartnerA, 'counterAStale'), false);
});

test('Removing an event assignment immediately revokes the event and its counters', () => {
  const afterRemoval = { ...partnerA, eventIds: ['evtA2'] };
  assert.deepEqual(effectiveEventIds(afterRemoval), ['evtA2']);
  assert.deepEqual(effectiveCounterIds(afterRemoval, counters), ['counterA2']);
  const ctx = buildPartnerContext(afterRemoval, counters, { uid: 'uidA', email: 'alpha@example.com' });
  assert.equal(canAccessEvent(ctx, 'evtA1'), false);
  assert.equal(canAccessCounter(ctx, 'counterA1'), false);
  const rows = scopePartnerTickets(tickets, { ...ctx, kind: 'partner' });
  assert.deepEqual(rows.map((r) => r.ticketId), []);
});

test('Sub-user scope is the explicit assignment, not the partner’s whole account', () => {
  assert.deepEqual(ctxSubA.eventIds, ['evtA1']);
  assert.equal(canAccessEvent(ctxSubA, 'evtA2'), false);
  // counterB1 is foreign and must be dropped even though it was listed.
  assert.deepEqual(ctxSubA.counterIds, ['counterA1']);
  assert.equal(canAccessCounter(ctxSubA, 'counterB1'), false);
});

test('Sub-user cannot access an unassigned counter', () => {
  assert.equal(canAccessCounter(ctxSubA, 'counterA2'), false);
  assert.equal(canAccessCounter(ctxSubA, 'counterAStale'), false);
  // Even a listed counter that serves none of the sub-user's events is dropped.
  const leaked = buildPartnerContext(partnerA, counters, {
    uid: 'uidSubA',
    email: 'aarav@example.com',
    subUser: { ...subUserA, counterIds: ['counterA1', 'counterA2'] },
  });
  assert.deepEqual(leaked.counterIds, ['counterA1']);
});

test('Sub-user without counter-access permission is still denied', () => {
  const restricted = buildPartnerContext(partnerA, counters, {
    uid: 'uidSubA',
    email: 'aarav@example.com',
    subUser: { ...subUserA, permissions: { ...subUserA.permissions, accessCounter: false } },
  });
  assert.equal(canAccessCounter(restricted, 'counterA1'), false);
});

test('A sub-user of another partner gets no scope when paired with partner A', () => {
  const foreign = buildPartnerContext(partnerA, counters, {
    uid: 'uidSubB',
    email: 'subb@example.com',
    subUser: { ...subUserA, id: 'subB', partnerId: 'partnerB', eventIds: ['evtB1'], counterIds: ['counterB1'] },
  });
  assert.deepEqual(foreign.eventIds, []);
  assert.deepEqual(foreign.counterIds, []);
});

test('Suspending a partner blocks the partner and every sub-user', () => {
  const denied = partnerAccessDenial(suspendedPartner);
  assert.ok(denied && denied.status === 403, 'suspended partner must be denied');
  const subDenied = partnerAccessDenial(suspendedPartner, {
    ...subUserA,
    partnerId: suspendedPartner.id,
  });
  assert.ok(subDenied && /suspended/i.test(subDenied.error), 'sub-user of a suspended partner must be denied');
  assert.equal(partnerAccessDenial(partnerA), null);
  const inactiveSub = partnerAccessDenial(partnerA, { ...subUserA, status: 'inactive' });
  assert.ok(inactiveSub && /inactive/i.test(inactiveSub.error));
});

test('Partner A cannot retrieve Partner B bookings through the scoped loader', () => {
  const rows = scopePartnerTickets(tickets, { ...ctxPartnerA, kind: 'partner' });
  assert.deepEqual(rows.map((r) => r.ticketId).sort(), ['tA1', 'tA2other']);
  assert.equal(rows.some((r) => r.eventId === 'evtB1'), false);
  // Crafted counter filter cannot widen the scope: filtering happens after.
  assert.deepEqual(
    rows.filter((r) => r.counterId === 'counterB1'),
    []
  );
  const rowsB = scopePartnerTickets(tickets, { ...ctxPartnerB, kind: 'partner' });
  assert.deepEqual(rowsB.map((r) => r.ticketId), ['tB1']);
  // A ticket must match BOTH an assigned event and an owned counter: the
  // cross-wired fixture is invisible to both partners.
  assert.equal(rows.some((r) => r.ticketId === 'tCross'), false);
  assert.equal(rowsB.some((r) => r.ticketId === 'tCross'), false);
});

test('Sub-user only sees own bookings without counter-sales permission', () => {
  const own = scopePartnerTickets(tickets, { ...ctxSubA, kind: 'sub_user' });
  assert.deepEqual(own.map((r) => r.ticketId), ['tA1']);
  const withCounterSales = scopePartnerTickets(tickets, {
    ...ctxSubA,
    kind: 'sub_user',
    permissions: { ...ctxSubA.permissions, viewCounterSales: true },
  });
  assert.deepEqual(withCounterSales.map((r) => r.ticketId).sort(), ['tA1', 'tA2other']);
});

test('Report totals are computed from authorized rows only', () => {
  const rows = scopePartnerTickets(tickets, { ...ctxPartnerA, kind: 'partner' });
  const report = summarizePartnerBookings(rows);
  assert.equal(report.totalBookings, 2);
  assert.equal(report.totalTickets, 3);
  assert.equal(report.totalRevenue, 4800);
  assert.equal(report.pendingPayments, 1);
  assert.equal(report.byEvent.every((e) => e.key === 'evtA1'), true);
  assert.equal(report.byCounter.some((c) => c.key === 'counterB1'), false);
});

test('Customer contact details are redacted for viewers without permission', () => {
  const rows = scopePartnerTickets(tickets, { ...ctxPartnerA, kind: 'partner' });
  const hidden = redactBookingForViewer(rows[0], false);
  assert.equal(hidden.attendeePhone, '');
  assert.equal(hidden.attendeeEmail, '');
  const visible = redactBookingForViewer(rows[0], true);
  assert.equal(visible.attendeePhone, '9999999999');
});

test('Partner-level rights never grant refunds or price edits to sub-users', () => {
  const elevatedPartner = { ...partnerA, permissions: { canAdjustPricing: true, canRefund: true, canScanTickets: true } };
  const subCtx = buildPartnerContext(elevatedPartner, counters, {
    uid: 'uidSubA',
    email: 'aarav@example.com',
    subUser: subUserA,
  });
  assert.equal(subCtx.permissions.canRefund, false);
  assert.equal(subCtx.permissions.canAdjustPricing, false);
  const partnerCtx = buildPartnerContext(elevatedPartner, counters, { uid: 'uidA', email: 'alpha@example.com' });
  assert.equal(partnerCtx.permissions.canRefund, true);
});

/* ------------------------------ report ------------------------------ */

console.log('Event Partner isolation suite');
console.log(results.join('\n'));
console.log(`\n${passed} checks passed.`);
