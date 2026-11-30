/**
 * tests/integration/refund-audit-trail.test.ts
 *
 * ARGON-49 – Refund processing and audit trail.
 *
 * Verifies, against the real database:
 * 1. A refund moves PAID -> REFUNDED, revokes tickets, releases sold seats and
 *    writes exactly one audit record with the refund details.
 * 2. A repeated refund is rejected and changes nothing (no second decrement, no second audit).
 * 3. Two refunds at the same time: exactly one succeeds, the other is rejected,
 *    soldCount is decremented once and only one audit record exists.
 * 4. A booking with a checked-in ticket is not eligible and nothing changes.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Role } from '@prisma/client';
import bcrypt from 'bcrypt';
import { buildApp } from '../../src/app';

const IDS = {
  admin: 'a0000000-0000-4000-8000-000000000049',
  organizer: 'a0000000-0000-4000-8000-000000000050',
  customer: 'a0000000-0000-4000-8000-000000000051',
  event: 'a0000000-0000-4000-8000-000000000052',
  tier: 'a0000000-0000-4000-8000-000000000053',
  booking: 'a0000000-0000-4000-8000-000000000054',
};
const QTY = 2;

describe('ARGON-49 refund processing and audit trail', () => {
  let app: FastifyInstance;
  let adminToken: string;

  const refundUrl = `/api/v1/admin/bookings/${IDS.booking}/refund`;

  async function cleanBooking() {
    await app.prisma.auditLog.deleteMany({ where: { entityId: IDS.booking } });
    await app.prisma.ticket.deleteMany({ where: { bookingId: IDS.booking } });
    await app.prisma.booking.deleteMany({ where: { id: IDS.booking } });
  }

  async function cleanAll() {
    await cleanBooking();
    await app.prisma.auditLog.deleteMany({ where: { actorId: IDS.admin } });
    await app.prisma.ticketTier.deleteMany({ where: { id: IDS.tier } });
    await app.prisma.event.deleteMany({ where: { id: IDS.event } });
    await app.prisma.user.deleteMany({ where: { id: { in: [IDS.admin, IDS.organizer, IDS.customer] } } });
  }

  /** A PAID booking with QTY tickets; the tier shows QTY seats sold. */
  async function seedPaidBooking(ticketStatuses: Array<'ACTIVE' | 'CHECKED_IN'> = ['ACTIVE', 'ACTIVE']) {
    await app.prisma.ticketTier.update({ where: { id: IDS.tier }, data: { soldCount: QTY, reservedCount: 0 } });
    await app.prisma.booking.create({
      data: {
        id: IDS.booking,
        userId: IDS.customer,
        eventId: IDS.event,
        tierId: IDS.tier,
        quantity: QTY,
        status: 'PAID',
        paymentAmount: 12,
        paymentReference: 'argon49testref000001',
        gatewayTransactionId: 'gw_argon49_test',
      },
    });
    for (const [i, status] of ticketStatuses.entries()) {
      await app.prisma.ticket.create({
        data: {
          bookingId: IDS.booking,
          eventId: IDS.event,
          status,
          qrToken: `argon49-test-token-${i}`,
          ...(status === 'CHECKED_IN' ? { checkedInAt: new Date() } : {}),
        },
      });
    }
  }

  async function soldCount() {
    return (await app.prisma.ticketTier.findUniqueOrThrow({ where: { id: IDS.tier } })).soldCount;
  }

  async function refundAuditLogs() {
    return app.prisma.auditLog.findMany({ where: { entityId: IDS.booking, action: 'BOOKING_REFUNDED' } });
  }

  function refund() {
    return app.inject({
      method: 'POST',
      url: refundUrl,
      headers: { authorization: `Bearer ${adminToken}` },
    });
  }

  beforeAll(async () => {
    app = await buildApp();
    adminToken = app.jwt.sign({ sub: IDS.admin, email: 'argon49-admin@argon.kh', role: Role.ADMIN });
    await cleanAll();

    const password = await bcrypt.hash('Password123!', 10);
    await app.prisma.user.create({
      data: { id: IDS.admin, email: 'argon49-admin@argon.kh', name: 'ARGON-49 Admin', password, role: Role.ADMIN },
    });
    await app.prisma.user.create({
      data: { id: IDS.organizer, email: 'argon49-org@argon.kh', name: 'ARGON-49 Organizer', password, role: Role.ORGANIZER },
    });
    await app.prisma.user.create({
      data: { id: IDS.customer, email: 'argon49-cust@argon.kh', name: 'ARGON-49 Customer', password, role: Role.CUSTOMER },
    });
    await app.prisma.event.create({
      data: {
        id: IDS.event,
        organizerId: IDS.organizer,
        title: 'ARGON-49 Test Event',
        description: 'Fixture for refund tests',
        venue: 'Test Venue',
        startsAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        status: 'PUBLISHED',
      },
    });
    await app.prisma.ticketTier.create({
      data: { id: IDS.tier, eventId: IDS.event, name: 'ARGON-49 GA', price: 10, capacity: 10 },
    });
  });

  beforeEach(async () => {
    await cleanBooking();
  });

  afterAll(async () => {
    await cleanAll();
    await app.close();
  });

  it('refunds a PAID booking: REFUNDED, tickets revoked, seats released, one audit record', async () => {
    await seedPaidBooking();

    const res = await refund();

    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('REFUNDED');

    const tickets = await app.prisma.ticket.findMany({ where: { bookingId: IDS.booking } });
    expect(tickets).toHaveLength(QTY);
    expect(tickets.every((t) => t.status === 'REVOKED')).toBe(true);
    expect(await soldCount()).toBe(0);

    const logs = await refundAuditLogs();
    expect(logs).toHaveLength(1);
    expect(logs[0].actorId).toBe(IDS.admin);
    expect(logs[0].metadata).toMatchObject({
      previousStatus: 'PAID',
      quantity: QTY,
      ticketsRevoked: QTY,
      paymentReference: 'argon49testref000001',
      gatewayTransactionId: 'gw_argon49_test',
    });
  });

  it('rejects a repeated refund and changes nothing', async () => {
    await seedPaidBooking();

    expect((await refund()).statusCode).toBe(200);
    const second = await refund();

    expect(second.statusCode).toBe(400);
    expect(await soldCount()).toBe(0); // not -QTY
    expect(await refundAuditLogs()).toHaveLength(1);
  });

  it('lets only one of two simultaneous refunds succeed (no double decrement, one audit record)', async () => {
    await seedPaidBooking();

    const [a, b] = await Promise.all([refund(), refund()]);

    const codes = [a.statusCode, b.statusCode].sort();
    expect(codes[0]).toBe(200);
    expect([400, 409]).toContain(codes[1]);

    const booking = await app.prisma.booking.findUniqueOrThrow({ where: { id: IDS.booking } });
    expect(booking.status).toBe('REFUNDED');
    expect(await soldCount()).toBe(0); // must never go negative
    expect(await refundAuditLogs()).toHaveLength(1);
  });

  it('does not refund a booking with a checked-in ticket (409) and changes nothing', async () => {
    await seedPaidBooking(['ACTIVE', 'CHECKED_IN']);

    const res = await refund();

    expect(res.statusCode).toBe(409);
    const booking = await app.prisma.booking.findUniqueOrThrow({ where: { id: IDS.booking } });
    expect(booking.status).toBe('PAID');
    expect(await soldCount()).toBe(QTY);
    expect(await refundAuditLogs()).toHaveLength(0);
    const checkedIn = await app.prisma.ticket.count({ where: { bookingId: IDS.booking, status: 'CHECKED_IN' } });
    expect(checkedIn).toBe(1);
  });
});
