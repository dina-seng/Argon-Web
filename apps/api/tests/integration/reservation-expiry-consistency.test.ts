/**
 * tests/integration/reservation-expiry-consistency.test.ts
 *
 * ARGON-30 – Reservation expiry and payment state consistency.
 *
 * Regression tests for:
 * 1. Hold expiry release (sweeper) is correct, idempotent and safe under concurrency.
 * 2. An expired booking is never settled by simulatePayment, and counters stay consistent.
 * 3. Payment settlement (reconcilePayment) is idempotent, also for concurrent calls.
 * 4. An approved gateway payment for an already EXPIRED booking does not settle it,
 *    and an approved payment for a booking the sweeper is about to expire is settled
 *    (late payment is accepted only when the gateway verifies it).
 * 5. Concurrent createBooking calls never oversell and never leak a raw
 *    serialization error (P2034) to the caller.
 *
 * The PayWay lookup (checkTransaction) is mocked; everything else uses the real database.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Role } from '@prisma/client';
import bcrypt from 'bcrypt';
import { buildApp } from '../../src/app';
import { runHoldReconciliation } from '../../src/jobs/holdReconciliation';
import { createBooking, simulatePayment } from '../../src/modules/bookings/service';
import { reconcilePayment } from '../../src/modules/payments/service';
import { checkTransaction } from '../../src/modules/payments/payway';

vi.mock('../../src/modules/payments/payway', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/modules/payments/payway')>();
  return { ...actual, checkTransaction: vi.fn() };
});

const IDS = {
  organizer: 'a0000000-0000-4000-8000-000000000030',
  customer: 'a0000000-0000-4000-8000-000000000031',
  event: 'a0000000-0000-4000-8000-000000000032',
  tier: 'a0000000-0000-4000-8000-000000000033',
  booking: 'a0000000-0000-4000-8000-000000000034',
  limitedTier: 'a0000000-0000-4000-8000-000000000035',
};
const CAPACITY = 10;
const QTY = 2;
const AMOUNT = 12;
const PAYMENT_REF = 'argon30testref000001';

describe('ARGON-30 reservation expiry and payment state consistency', () => {
  let app: FastifyInstance;

  async function cleanBookingData() {
    await app.prisma.ticket.deleteMany({ where: { booking: { tierId: { in: [IDS.tier, IDS.limitedTier] } } } });
    await app.prisma.booking.deleteMany({ where: { tierId: { in: [IDS.tier, IDS.limitedTier] } } });
  }

  async function cleanAll() {
    await cleanBookingData();
    await app.prisma.ticketTier.deleteMany({ where: { id: { in: [IDS.tier, IDS.limitedTier] } } });
    await app.prisma.event.deleteMany({ where: { id: IDS.event } });
    await app.prisma.user.deleteMany({ where: { id: { in: [IDS.organizer, IDS.customer] } } });
  }

  /** Create a PENDING booking holding QTY seats. Pass withPayment for a booking that has a PayWay payment started. */
  async function createPendingBooking(expiresAt: Date, withPayment = false) {
    await app.prisma.ticketTier.update({
      where: { id: IDS.tier },
      data: { soldCount: 0, reservedCount: QTY },
    });
    return app.prisma.booking.create({
      data: {
        id: IDS.booking,
        userId: IDS.customer,
        eventId: IDS.event,
        tierId: IDS.tier,
        quantity: QTY,
        status: 'PENDING',
        expiresAt,
        paymentAmount: AMOUNT,
        ...(withPayment
          ? {
              paymentReference: PAYMENT_REF,
              paymentMethod: 'KHQR' as const,
              paymentExpiresAt: new Date(Date.now() + 5 * 60 * 1000),
            }
          : {}),
      },
    });
  }

  async function tierCounts(tierId = IDS.tier) {
    const t = await app.prisma.ticketTier.findUniqueOrThrow({ where: { id: tierId } });
    return { sold: t.soldCount, reserved: t.reservedCount };
  }

  async function ticketCount() {
    return app.prisma.ticket.count({ where: { bookingId: IDS.booking } });
  }

  async function bookingStatus() {
    return (await app.prisma.booking.findUniqueOrThrow({ where: { id: IDS.booking } })).status;
  }

  function gatewayApproves() {
    vi.mocked(checkTransaction).mockResolvedValue({
      payment_status: 'APPROVED',
      payment_status_code: 0,
      payment_currency: 'USD',
      original_amount: AMOUNT,
      payment_amount: AMOUNT,
    } as never);
  }

  const past = () => new Date(Date.now() - 60 * 1000);
  const future = () => new Date(Date.now() + 10 * 60 * 1000);

  beforeAll(async () => {
    app = await buildApp();
    await cleanAll();

    const password = await bcrypt.hash('Password123!', 10);
    await app.prisma.user.create({
      data: { id: IDS.organizer, email: 'argon30-org@argon.kh', name: 'ARGON-30 Organizer', password, role: Role.ORGANIZER },
    });
    await app.prisma.user.create({
      data: { id: IDS.customer, email: 'argon30-cust@argon.kh', name: 'ARGON-30 Customer', password, role: Role.CUSTOMER },
    });
    await app.prisma.event.create({
      data: {
        id: IDS.event,
        organizerId: IDS.organizer,
        title: 'ARGON-30 Test Event',
        description: 'Fixture for reservation consistency tests',
        venue: 'Test Venue',
        startsAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        status: 'PUBLISHED',
      },
    });
    await app.prisma.ticketTier.create({
      data: { id: IDS.tier, eventId: IDS.event, name: 'ARGON-30 GA', price: 10, capacity: CAPACITY },
    });
    await app.prisma.ticketTier.create({
      data: { id: IDS.limitedTier, eventId: IDS.event, name: 'ARGON-30 Last Seat', price: 10, capacity: 1 },
    });
  });

  beforeEach(async () => {
    vi.mocked(checkTransaction).mockReset();
    await cleanBookingData();
    await app.prisma.ticketTier.update({ where: { id: IDS.limitedTier }, data: { soldCount: 0, reservedCount: 0 } });
  });

  afterAll(async () => {
    await cleanAll();
    await app.close();
  });

  // ---------------------------------------------------------------------------
  // Sweeper
  // ---------------------------------------------------------------------------
  describe('hold sweeper', () => {
    it('expires an overdue PENDING booking and releases its seats', async () => {
      await createPendingBooking(past());

      await runHoldReconciliation(app);

      expect(await bookingStatus()).toBe('EXPIRED');
      expect(await tierCounts()).toEqual({ sold: 0, reserved: 0 });
    });

    it('is idempotent: running twice releases seats only once', async () => {
      await createPendingBooking(past());

      await runHoldReconciliation(app);
      await runHoldReconciliation(app);

      expect(await tierCounts()).toEqual({ sold: 0, reserved: 0 });
    });

    it('is safe when two sweeps run at the same time', async () => {
      await createPendingBooking(past());

      await Promise.all([runHoldReconciliation(app), runHoldReconciliation(app)]);

      expect(await tierCounts()).toEqual({ sold: 0, reserved: 0 });
    });

    it('does not touch a PENDING booking that has not expired yet', async () => {
      await createPendingBooking(future());

      await runHoldReconciliation(app);

      expect(await bookingStatus()).toBe('PENDING');
      expect(await tierCounts()).toEqual({ sold: 0, reserved: QTY });
    });

    it('settles instead of expiring when PayWay confirms an approved payment for the overdue hold', async () => {
      await createPendingBooking(past(), true);
      gatewayApproves();

      await runHoldReconciliation(app);

      expect(await bookingStatus()).toBe('PAID');
      expect(await tierCounts()).toEqual({ sold: QTY, reserved: 0 });
      expect(await ticketCount()).toBe(QTY);
    });
  });

  // ---------------------------------------------------------------------------
  // simulatePayment
  // ---------------------------------------------------------------------------
  describe('simulatePayment', () => {
    it('settles a live PENDING booking once and mints exactly QTY tickets', async () => {
      await createPendingBooking(future());

      await simulatePayment(app, IDS.booking, IDS.customer);

      expect(await bookingStatus()).toBe('PAID');
      expect(await tierCounts()).toEqual({ sold: QTY, reserved: 0 });
      expect(await ticketCount()).toBe(QTY);
    });

    it('rejects an EXPIRED booking and leaves counters and tickets unchanged', async () => {
      await createPendingBooking(past());
      await runHoldReconciliation(app); // booking -> EXPIRED, reserved -> 0

      await expect(simulatePayment(app, IDS.booking, IDS.customer)).rejects.toMatchObject({ statusCode: 409 });

      expect(await bookingStatus()).toBe('EXPIRED');
      expect(await tierCounts()).toEqual({ sold: 0, reserved: 0 }); // reserved must never go negative
      expect(await ticketCount()).toBe(0);
    });

    it('rejects a PENDING booking that is past expiresAt before the sweeper has run', async () => {
      await createPendingBooking(past());

      await expect(simulatePayment(app, IDS.booking, IDS.customer)).rejects.toMatchObject({ statusCode: 409 });

      expect(await bookingStatus()).toBe('PENDING');
      expect(await ticketCount()).toBe(0);
    });

    it('is idempotent for repeated requests (tickets minted once)', async () => {
      await createPendingBooking(future());

      await simulatePayment(app, IDS.booking, IDS.customer);
      await simulatePayment(app, IDS.booking, IDS.customer);

      expect(await tierCounts()).toEqual({ sold: QTY, reserved: 0 });
      expect(await ticketCount()).toBe(QTY);
    });

    it('is idempotent for concurrent requests (tickets minted once, no error)', async () => {
      await createPendingBooking(future());

      const results = await Promise.allSettled([
        simulatePayment(app, IDS.booking, IDS.customer),
        simulatePayment(app, IDS.booking, IDS.customer),
      ]);

      expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
      expect(await tierCounts()).toEqual({ sold: QTY, reserved: 0 });
      expect(await ticketCount()).toBe(QTY);
    });
  });

  // ---------------------------------------------------------------------------
  // reconcilePayment (PayWay callback / sweeper path)
  // ---------------------------------------------------------------------------
  describe('reconcilePayment', () => {
    it('settles a PENDING booking once and mints exactly QTY tickets', async () => {
      await createPendingBooking(future(), true);
      gatewayApproves();

      await reconcilePayment(app, PAYMENT_REF);

      expect(await bookingStatus()).toBe('PAID');
      expect(await tierCounts()).toEqual({ sold: QTY, reserved: 0 });
      expect(await ticketCount()).toBe(QTY);
    });

    it('is idempotent for a repeated callback (tickets minted once)', async () => {
      await createPendingBooking(future(), true);
      gatewayApproves();

      await reconcilePayment(app, PAYMENT_REF);
      await expect(reconcilePayment(app, PAYMENT_REF)).resolves.toBeUndefined();

      expect(await tierCounts()).toEqual({ sold: QTY, reserved: 0 });
      expect(await ticketCount()).toBe(QTY);
    });

    it('is idempotent for concurrent callbacks (no error for the duplicate, tickets minted once)', async () => {
      await createPendingBooking(future(), true);
      gatewayApproves();

      const results = await Promise.allSettled([
        reconcilePayment(app, PAYMENT_REF),
        reconcilePayment(app, PAYMENT_REF),
      ]);

      expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
      expect(await tierCounts()).toEqual({ sold: QTY, reserved: 0 });
      expect(await ticketCount()).toBe(QTY);
    });

    it('does not settle an EXPIRED booking even if PayWay approved it (needs manual reconciliation)', async () => {
      await createPendingBooking(past(), true);
      await app.prisma.booking.update({ where: { id: IDS.booking }, data: { paymentExpiresAt: new Date(Date.now() + 60_000) } });
      // Expire it without the gateway confirming, then the late approval arrives.
      vi.mocked(checkTransaction).mockResolvedValue(null as never);
      await runHoldReconciliation(app);
      expect(await bookingStatus()).toBe('EXPIRED');
      gatewayApproves();

      await expect(reconcilePayment(app, PAYMENT_REF)).resolves.toBeUndefined();

      expect(await bookingStatus()).toBe('EXPIRED');
      expect(await tierCounts()).toEqual({ sold: 0, reserved: 0 });
      expect(await ticketCount()).toBe(0);
    });

    it('rejects an approved payment whose amount differs from the booking total', async () => {
      await createPendingBooking(future(), true);
      vi.mocked(checkTransaction).mockResolvedValue({
        payment_status: 'APPROVED',
        payment_status_code: 0,
        payment_currency: 'USD',
        original_amount: AMOUNT,
        payment_amount: AMOUNT - 1,
      } as never);

      await expect(reconcilePayment(app, PAYMENT_REF)).rejects.toMatchObject({ statusCode: 409 });

      expect(await bookingStatus()).toBe('PENDING');
      expect(await tierCounts()).toEqual({ sold: 0, reserved: QTY });
      expect(await ticketCount()).toBe(0);
    });

    it('keeps counters consistent when the sweeper and a callback run together', async () => {
      await createPendingBooking(past(), true);
      gatewayApproves();

      await Promise.allSettled([runHoldReconciliation(app), reconcilePayment(app, PAYMENT_REF)]);

      const status = await bookingStatus();
      const counts = await tierCounts();
      const tickets = await ticketCount();

      // Exactly one outcome is allowed: PAID with QTY tickets, or EXPIRED with none.
      if (status === 'PAID') {
        expect(counts).toEqual({ sold: QTY, reserved: 0 });
        expect(tickets).toBe(QTY);
      } else {
        expect(status).toBe('EXPIRED');
        expect(counts).toEqual({ sold: 0, reserved: 0 });
        expect(tickets).toBe(0);
      }
    });
  });

  // ---------------------------------------------------------------------------
  // createBooking – concurrency and serialization conflicts
  // ---------------------------------------------------------------------------
  describe('createBooking under concurrency', () => {
    it('never oversells the last seat and fails the losers with a clean 409', async () => {
      const attempts = Array.from({ length: 4 }, () =>
        createBooking(app, { userId: IDS.customer, tierId: IDS.limitedTier, eventId: IDS.event, quantity: 1 }),
      );

      const results = await Promise.allSettled(attempts);

      const won = results.filter((r) => r.status === 'fulfilled');
      const lost = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');

      expect(won).toHaveLength(1);
      // A serialization conflict (Prisma P2034) must never reach the caller as a raw error.
      for (const r of lost) {
        expect(r.reason).toMatchObject({ statusCode: 409 });
      }
      expect(await tierCounts(IDS.limitedTier)).toEqual({ sold: 0, reserved: 1 });
    });
  });
});
