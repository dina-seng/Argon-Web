/**
 * modules/admin/reconciliation.ts – Payment reconciliation dashboard (read-only).
 *
 * ARGON-48. Lists payment records as PENDING, SETTLED or MISMATCHED so admins can
 * review discrepancies. This module only reads: it never changes a booking, a ticket
 * tier or any other settlement state.
 *
 * A "payment record" is a booking that has a payment reference or gateway transaction,
 * or that is PAID / REFUNDED.
 *
 * Discrepancy (issue) codes:
 * - PAID_WITHOUT_GATEWAY_REF : PAID but no gateway transaction id is stored
 * - TICKET_COUNT_MISMATCH    : PAID but the number of tickets differs from the quantity
 * - AMOUNT_MISMATCH          : PENDING/PAID and the stored amount differs from tier price x quantity + service fee
 * - PAYMENT_NOT_SETTLED      : EXPIRED/CANCELLED but a gateway transaction id exists (money may have been taken)
 * - STUCK_PENDING            : still PENDING well after the hold expired (the sweeper has not resolved it)
 */

import { Prisma } from '@prisma/client';
import type { PrismaClient } from '@prisma/client';
import { SERVICE_FEE } from '@argon/shared';
import {
  RECONCILIATION_ISSUES,
  RECONCILIATION_STATES,
  type ReconciliationQuery,
} from './schema.js';

export const STUCK_PENDING_GRACE_MINUTES = 5;

export type ReconciliationState = (typeof RECONCILIATION_STATES)[number];
export type ReconciliationIssue = (typeof RECONCILIATION_ISSUES)[number];

interface ClassifiedRow {
  id: string;
  state: ReconciliationState;
  issues: ReconciliationIssue[];
}

/** Builds the CTE that classifies every payment record. Pure SQL, no writes. */
function classifiedPaymentsCte(): Prisma.Sql {
  return Prisma.sql`
    WITH base AS (
      SELECT
        b.id,
        b.status::text AS status,
        b.quantity,
        b."paymentAmount",
        b."paymentReference",
        b."gatewayTransactionId",
        b."expiresAt",
        b."createdAt",
        tt.price AS price,
        (SELECT COUNT(*) FROM "Ticket" t WHERE t."bookingId" = b.id) AS ticket_count
      FROM "Booking" b
      JOIN "TicketTier" tt ON tt.id = b."tierId"
      WHERE b."paymentReference" IS NOT NULL
         OR b."gatewayTransactionId" IS NOT NULL
         OR b.status::text IN ('PAID', 'REFUNDED')
    ),
    flagged AS (
      SELECT
        base.*,
        array_remove(ARRAY[
          CASE WHEN status = 'PAID' AND "gatewayTransactionId" IS NULL
               THEN 'PAID_WITHOUT_GATEWAY_REF'::text END,
          CASE WHEN status = 'PAID' AND ticket_count <> quantity
               THEN 'TICKET_COUNT_MISMATCH'::text END,
          CASE WHEN "paymentAmount" IS NOT NULL
                AND status IN ('PENDING', 'PAID')
                AND "paymentAmount" <> price * quantity + ${SERVICE_FEE}
               THEN 'AMOUNT_MISMATCH'::text END,
          CASE WHEN status IN ('EXPIRED', 'CANCELLED') AND "gatewayTransactionId" IS NOT NULL
               THEN 'PAYMENT_NOT_SETTLED'::text END,
          CASE WHEN status = 'PENDING'
                AND "expiresAt" < now() - make_interval(mins => ${STUCK_PENDING_GRACE_MINUTES})
               THEN 'STUCK_PENDING'::text END
        ], NULL) AS issues
      FROM base
    ),
    classified AS (
      SELECT
        flagged.*,
        CASE
          WHEN cardinality(issues) > 0 THEN 'MISMATCHED'
          WHEN status = 'PENDING' THEN 'PENDING'
          ELSE 'SETTLED'
        END AS state
      FROM flagged
    )
  `;
}

function searchCondition(search: string | undefined): Prisma.Sql {
  if (!search) return Prisma.sql`TRUE`;
  const like = `%${search.replace(/[\\%_]/g, '\\$&')}%`;
  return Prisma.sql`(
    "paymentReference" ILIKE ${like}
    OR "gatewayTransactionId" ILIKE ${like}
    OR id::text ILIKE ${like}
  )`;
}

export async function listPaymentReconciliation(prisma: PrismaClient, query: ReconciliationQuery) {
  const page = query.page;
  const limit = query.limit;
  const offset = (page - 1) * limit;

  const conditions: Prisma.Sql[] = [searchCondition(query.search)];
  if (query.state) conditions.push(Prisma.sql`state = ${query.state}`);
  if (query.issue) conditions.push(Prisma.sql`${query.issue}::text = ANY(issues)`);
  const where = Prisma.join(conditions, ' AND ');

  const cte = classifiedPaymentsCte();
  const searchOnly = searchCondition(query.search);

  const [rows, totalRows, stateRows, issueRows] = await Promise.all([
    prisma.$queryRaw<ClassifiedRow[]>(Prisma.sql`
      ${cte}
      SELECT id, state, issues FROM classified
      WHERE ${where}
      ORDER BY "createdAt" DESC, id
      LIMIT ${limit} OFFSET ${offset}
    `),
    prisma.$queryRaw<Array<{ total: bigint }>>(Prisma.sql`
      ${cte}
      SELECT COUNT(*) AS total FROM classified WHERE ${where}
    `),
    prisma.$queryRaw<Array<{ state: ReconciliationState; count: bigint }>>(Prisma.sql`
      ${cte}
      SELECT state, COUNT(*) AS count FROM classified WHERE ${searchOnly} GROUP BY state
    `),
    prisma.$queryRaw<Array<{ issue: ReconciliationIssue; count: bigint }>>(Prisma.sql`
      ${cte}
      SELECT issue, COUNT(*) AS count
      FROM classified, unnest(issues) AS issue
      WHERE ${searchOnly}
      GROUP BY issue
    `),
  ]);

  const total = Number(totalRows[0]?.total ?? 0);

  const byState = Object.fromEntries(RECONCILIATION_STATES.map((s) => [s, 0])) as Record<ReconciliationState, number>;
  for (const r of stateRows) byState[r.state] = Number(r.count);

  const byIssue = Object.fromEntries(RECONCILIATION_ISSUES.map((i) => [i, 0])) as Record<ReconciliationIssue, number>;
  for (const r of issueRows) byIssue[r.issue] = Number(r.count);

  const ids = rows.map((r) => r.id);
  const details = ids.length
    ? await prisma.booking.findMany({
        where: { id: { in: ids } },
        select: {
          id: true,
          status: true,
          quantity: true,
          paymentReference: true,
          paymentAmount: true,
          paymentMethod: true,
          paymentExpiresAt: true,
          gatewayTransactionId: true,
          expiresAt: true,
          createdAt: true,
          updatedAt: true,
          user: { select: { name: true, email: true } },
          event: { select: { id: true, title: true } },
          tier: { select: { name: true, price: true } },
          _count: { select: { tickets: true } },
        },
      })
    : [];
  const byId = new Map(details.map((d) => [d.id, d]));

  const data = rows.flatMap((r) => {
    const d = byId.get(r.id);
    if (!d) return [];
    return [
      {
        id: d.id,
        state: r.state,
        issues: r.issues,
        bookingStatus: d.status,
        quantity: d.quantity,
        ticketCount: d._count.tickets,
        amount: d.paymentAmount === null ? null : Number(d.paymentAmount),
        expectedAmount: Number(d.tier.price) * d.quantity + SERVICE_FEE,
        paymentMethod: d.paymentMethod,
        paymentReference: d.paymentReference,
        gatewayTransactionId: d.gatewayTransactionId,
        paymentExpiresAt: d.paymentExpiresAt,
        holdExpiresAt: d.expiresAt,
        customerName: d.user.name,
        customerEmail: d.user.email,
        eventTitle: d.event.title,
        tierName: d.tier.name,
        createdAt: d.createdAt,
        updatedAt: d.updatedAt,
      },
    ];
  });

  return {
    data,
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
    summary: { byState, byIssue },
  };
}
