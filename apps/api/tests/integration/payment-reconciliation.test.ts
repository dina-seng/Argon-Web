/**
 * tests/integration/payment-reconciliation.test.ts
 *
 * ARGON-48 – Payment reconciliation dashboard.
 *
 * Verifies, against the real database:
 * 1. Payment records are classified as PENDING / SETTLED / MISMATCHED with the right issue codes.
 * 2. Results can be filtered by state, by issue and by search text; the summary matches.
 * 3. Only admins can read it (401 / 403 otherwise).
 * 4. Reading the dashboard never changes settlement state (bookings, tickets, tier counters).
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Role } from '@prisma/client';
import bcrypt from 'bcrypt';
import { SERVICE_FEE } from '@argon/shared';
import { buildApp } from '../../src/app';

const IDS = {
  admin: 'a0000000-0000-4000-8000-000000000148',
  organizer: 'a0000000-0000-4000-8000-000000000149',
  customer: 'a0000000-0000-4000-8000-000000000150',
  event: 'a0000000-0000-4000-8000-000000000151',
  tier: 'a0000000-0000-4000-8000-000000000152',
};
const bookingId = (n: number) => `a0000000-0000-4000-8000-0000000001${60 + n}`;

const PRICE = 10;
const QTY = 2;
const RIGHT_AMOUNT = PRICE * QTY + SERVICE_FEE;
const PREFIX = 'argon48-';

interface Seed {
  n: number;
  name: string;
  status: 'PENDING' | 'PAID' | 'EXPIRED' | 'REFUNDED';
  expiresAt: Date;
  amount: number;
  gatewayTransactionId: string | null;
  tickets: number;
  ticketStatus?: 'ACTIVE' | 'REVOKED';
  expectState: 'PENDING' | 'SETTLED' | 'MISMATCHED';
  expectIssues: string[];
}

const future = () => new Date(Date.now() + 10 * 60 * 1000);
const longAgo = () => new Date(Date.now() - 30 * 60 * 1000);

const SEEDS: Seed[] = [
  { n: 1, name: 'pending-live', status: 'PENDING', expiresAt: future(), amount: RIGHT_AMOUNT, gatewayTransactionId: null, tickets: 0, expectState: 'PENDING', expectIssues: [] },
  { n: 2, name: 'settled', status: 'PAID', expiresAt: future(), amount: RIGHT_AMOUNT, gatewayTransactionId: 'gw-ok', tickets: QTY, expectState: 'SETTLED', expectIssues: [] },
  { n: 3, name: 'paid-no-gateway-ref', status: 'PAID', expiresAt: future(), amount: RIGHT_AMOUNT, gatewayTransactionId: null, tickets: QTY, expectState: 'MISMATCHED', expectIssues: ['PAID_WITHOUT_GATEWAY_REF'] },
  { n: 4, name: 'ticket-count', status: 'PAID', expiresAt: future(), amount: RIGHT_AMOUNT, gatewayTransactionId: 'gw-count', tickets: 1, expectState: 'MISMATCHED', expectIssues: ['TICKET_COUNT_MISMATCH'] },
  { n: 5, name: 'expired-but-charged', status: 'EXPIRED', expiresAt: longAgo(), amount: RIGHT_AMOUNT, gatewayTransactionId: 'gw-late', tickets: 0, expectState: 'MISMATCHED', expectIssues: ['PAYMENT_NOT_SETTLED'] },
  { n: 6, name: 'stuck-pending', status: 'PENDING', expiresAt: longAgo(), amount: RIGHT_AMOUNT, gatewayTransactionId: null, tickets: 0, expectState: 'MISMATCHED', expectIssues: ['STUCK_PENDING'] },
  { n: 7, name: 'wrong-amount', status: 'PENDING', expiresAt: future(), amount: RIGHT_AMOUNT - 5, gatewayTransactionId: null, tickets: 0, expectState: 'MISMATCHED', expectIssues: ['AMOUNT_MISMATCH'] },
  { n: 8, name: 'refunded', status: 'REFUNDED', expiresAt: future(), amount: RIGHT_AMOUNT, gatewayTransactionId: 'gw-refund', tickets: QTY, ticketStatus: 'REVOKED', expectState: 'SETTLED', expectIssues: [] },
];

describe('ARGON-48 payment reconciliation dashboard', () => {
  let app: FastifyInstance;
  let adminToken: string;
  let customerToken: string;

  const ids = SEEDS.map((s) => bookingId(s.n));

  async function cleanAll() {
    await app.prisma.ticket.deleteMany({ where: { bookingId: { in: ids } } });
    await app.prisma.booking.deleteMany({ where: { id: { in: ids } } });
    await app.prisma.ticketTier.deleteMany({ where: { id: IDS.tier } });
    await app.prisma.event.deleteMany({ where: { id: IDS.event } });
    await app.prisma.user.deleteMany({ where: { id: { in: [IDS.admin, IDS.organizer, IDS.customer] } } });
  }

  async function get(query: string, token: string | null = adminToken) {
    return app.inject({
      method: 'GET',
      url: `/api/v1/admin/payments/reconciliation?search=${PREFIX}&${query}`,
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
  }

  async function snapshot() {
    const bookings = await app.prisma.booking.findMany({
      where: { id: { in: ids } },
      orderBy: { id: 'asc' },
      select: { id: true, status: true, gatewayTransactionId: true, updatedAt: true },
    });
    const tier = await app.prisma.ticketTier.findUniqueOrThrow({ where: { id: IDS.tier } });
    const tickets = await app.prisma.ticket.count({ where: { bookingId: { in: ids } } });
    return JSON.stringify({ bookings, sold: tier.soldCount, reserved: tier.reservedCount, tickets });
  }

  beforeAll(async () => {
    app = await buildApp();
    adminToken = app.jwt.sign({ sub: IDS.admin, email: 'argon48-admin@argon.kh', role: Role.ADMIN });
    customerToken = app.jwt.sign({ sub: IDS.customer, email: 'argon48-cust@argon.kh', role: Role.CUSTOMER });
    await cleanAll();

    const password = await bcrypt.hash('Password123!', 10);
    await app.prisma.user.create({ data: { id: IDS.admin, email: 'argon48-admin@argon.kh', name: 'ARGON-48 Admin', password, role: Role.ADMIN } });
    await app.prisma.user.create({ data: { id: IDS.organizer, email: 'argon48-org@argon.kh', name: 'ARGON-48 Organizer', password, role: Role.ORGANIZER } });
    await app.prisma.user.create({ data: { id: IDS.customer, email: 'argon48-cust@argon.kh', name: 'ARGON-48 Customer', password, role: Role.CUSTOMER } });
    await app.prisma.event.create({
      data: {
        id: IDS.event,
        organizerId: IDS.organizer,
        title: 'ARGON-48 Test Event',
        description: 'Fixture for reconciliation tests',
        venue: 'Test Venue',
        startsAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        status: 'PUBLISHED',
      },
    });
    await app.prisma.ticketTier.create({ data: { id: IDS.tier, eventId: IDS.event, name: 'ARGON-48 GA', price: PRICE, capacity: 50 } });

    for (const s of SEEDS) {
      await app.prisma.booking.create({
        data: {
          id: bookingId(s.n),
          userId: IDS.customer,
          eventId: IDS.event,
          tierId: IDS.tier,
          quantity: QTY,
          status: s.status,
          expiresAt: s.expiresAt,
          paymentAmount: s.amount,
          paymentReference: `${PREFIX}${s.name}`,
          gatewayTransactionId: s.gatewayTransactionId,
        },
      });
      for (let i = 0; i < s.tickets; i++) {
        await app.prisma.ticket.create({
          data: {
            bookingId: bookingId(s.n),
            eventId: IDS.event,
            status: s.ticketStatus ?? 'ACTIVE',
            qrToken: `${PREFIX}tok-${s.n}-${i}`,
          },
        });
      }
    }
  });

  afterAll(async () => {
    await cleanAll();
    await app.close();
  });

  it('classifies every record with the right state and issue codes', async () => {
    const res = await get('limit=100');

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.total).toBe(SEEDS.length);

    for (const s of SEEDS) {
      const row = body.data.find((r: { id: string }) => r.id === bookingId(s.n));
      expect(row, s.name).toBeDefined();
      expect(row.state, s.name).toBe(s.expectState);
      expect([...row.issues].sort(), s.name).toEqual([...s.expectIssues].sort());
    }
  });

  it('returns a summary that matches the classification', async () => {
    const body = (await get('limit=100')).json();

    expect(body.summary.byState).toEqual({ PENDING: 1, SETTLED: 2, MISMATCHED: 5 });
    expect(body.summary.byIssue).toEqual({
      PAID_WITHOUT_GATEWAY_REF: 1,
      TICKET_COUNT_MISMATCH: 1,
      AMOUNT_MISMATCH: 1,
      PAYMENT_NOT_SETTLED: 1,
      STUCK_PENDING: 1,
    });
  });

  it('filters by state', async () => {
    const mismatched = (await get('state=MISMATCHED&limit=100')).json();
    expect(mismatched.total).toBe(5);
    expect(mismatched.data.every((r: { state: string }) => r.state === 'MISMATCHED')).toBe(true);

    const settled = (await get('state=SETTLED&limit=100')).json();
    expect(settled.data.map((r: { id: string }) => r.id).sort()).toEqual([bookingId(2), bookingId(8)].sort());

    const pending = (await get('state=PENDING&limit=100')).json();
    expect(pending.data.map((r: { id: string }) => r.id)).toEqual([bookingId(1)]);
  });

  it('filters by issue', async () => {
    const res = (await get('issue=PAYMENT_NOT_SETTLED&limit=100')).json();

    expect(res.total).toBe(1);
    expect(res.data[0].id).toBe(bookingId(5));
    expect(res.data[0].gatewayTransactionId).toBe('gw-late');
  });

  it('filters by search text and paginates', async () => {
    const one = (await app.inject({
      method: 'GET',
      url: `/api/v1/admin/payments/reconciliation?search=${PREFIX}stuck-pending`,
      headers: { authorization: `Bearer ${adminToken}` },
    })).json();
    expect(one.total).toBe(1);
    expect(one.data[0].id).toBe(bookingId(6));

    const page1 = (await get('limit=3&page=1')).json();
    const page3 = (await get('limit=3&page=3')).json();
    expect(page1.data).toHaveLength(3);
    expect(page1.totalPages).toBe(3);
    expect(page3.data).toHaveLength(2);
  });

  it('rejects requests without a token (401) and non-admins (403)', async () => {
    expect((await get('', null)).statusCode).toBe(401);
    expect((await get('', customerToken)).statusCode).toBe(403);
  });

  it('is read-only: reading never changes bookings, tickets or tier counters', async () => {
    const before = await snapshot();

    await get('limit=100');
    await get('state=MISMATCHED');
    await get('issue=STUCK_PENDING');

    expect(await snapshot()).toBe(before);
  });
});
