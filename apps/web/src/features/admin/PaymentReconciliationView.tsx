import { useState, useEffect, useCallback } from 'react';
import { Button } from '../../components/ui/Button';
import { Badge } from '../../components/ui/Badge';
import { api } from '../../lib/api';

export type ReconciliationState = 'PENDING' | 'SETTLED' | 'MISMATCHED';
export type ReconciliationIssue =
  | 'PAID_WITHOUT_GATEWAY_REF'
  | 'TICKET_COUNT_MISMATCH'
  | 'AMOUNT_MISMATCH'
  | 'PAYMENT_NOT_SETTLED'
  | 'STUCK_PENDING';

export interface ReconciliationItem {
  id: string;
  state: ReconciliationState;
  issues: ReconciliationIssue[];
  bookingStatus: string;
  quantity: number;
  ticketCount: number;
  amount: number | null;
  expectedAmount: number;
  paymentMethod: string | null;
  paymentReference: string | null;
  gatewayTransactionId: string | null;
  paymentExpiresAt: string | null;
  holdExpiresAt: string | null;
  customerName: string | null;
  customerEmail: string;
  eventTitle: string;
  tierName: string;
  createdAt: string;
  updatedAt: string;
}

export interface PaginatedReconciliationResponse {
  data: ReconciliationItem[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  summary: {
    byState: Record<ReconciliationState, number>;
    byIssue: Record<ReconciliationIssue, number>;
  };
}

export interface PaymentReconciliationViewProps {
  pageSize?: number;
}

const STATE_TABS: Array<{ id: ReconciliationState | 'ALL'; label: string }> = [
  { id: 'ALL', label: 'All' },
  { id: 'PENDING', label: 'Pending' },
  { id: 'SETTLED', label: 'Settled' },
  { id: 'MISMATCHED', label: 'Mismatched' },
];

const ISSUE_LABELS: Record<ReconciliationIssue, string> = {
  PAID_WITHOUT_GATEWAY_REF: 'Paid, no gateway reference',
  TICKET_COUNT_MISMATCH: 'Ticket count differs',
  AMOUNT_MISMATCH: 'Amount differs from price',
  PAYMENT_NOT_SETTLED: 'Charged but not settled',
  STUCK_PENDING: 'Pending past expiry',
};

const stateVariant = (state: ReconciliationState) =>
  state === 'SETTLED' ? 'success' : state === 'MISMATCHED' ? 'error' : 'warning';

const formatMoney = (n: number | null) => (n === null ? '—' : `$${n.toFixed(2)}`);

const formatDate = (iso: string | null) => {
  if (!iso) return '—';
  try {
    const d = new Date(iso);
    return `${d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' })} ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  } catch {
    return iso;
  }
};

export function PaymentReconciliationView({ pageSize = 10 }: PaymentReconciliationViewProps) {
  const [items, setItems] = useState<ReconciliationItem[]>([]);
  const [summary, setSummary] = useState<PaginatedReconciliationResponse['summary'] | null>(null);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [stateFilter, setStateFilter] = useState<ReconciliationState | 'ALL'>('ALL');
  const [issueFilter, setIssueFilter] = useState<ReconciliationIssue | 'ALL'>('ALL');
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      params.set('page', String(page));
      params.set('limit', String(pageSize));
      if (stateFilter !== 'ALL') params.set('state', stateFilter);
      if (issueFilter !== 'ALL') params.set('issue', issueFilter);
      if (search) params.set('search', search);

      const res = await api.get<PaginatedReconciliationResponse>(
        `/api/v1/admin/payments/reconciliation?${params.toString()}`,
      );
      setItems(res.data);
      setSummary(res.summary);
      setTotal(res.total);
      setTotalPages(res.totalPages);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to load payment records.');
    } finally {
      setIsLoading(false);
    }
  }, [page, pageSize, stateFilter, issueFilter, search]);

  useEffect(() => {
    void load();
  }, [load]);

  const summaryCards: Array<{ id: ReconciliationState; label: string }> = [
    { id: 'PENDING', label: 'Pending' },
    { id: 'SETTLED', label: 'Settled' },
    { id: 'MISMATCHED', label: 'Mismatched' },
  ];

  return (
    <div className="space-y-6 animate-fade-in text-slate-800 dark:text-slate-100 pb-16">
      {/* Header */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between border-b border-slate-200/70 dark:border-slate-800 pb-6">
        <div>
          <h1 className="text-2xl sm:text-3xl font-display font-extrabold tracking-tight text-slate-900 dark:text-white">
            Payment Reconciliation
          </h1>
          <p className="mt-1 text-xs sm:text-sm text-slate-500 dark:text-slate-400">
            Review pending, settled and mismatched payments. This page is read-only and never changes a payment.
          </p>
        </div>
        <Button
          variant="secondary"
          size="md"
          onClick={() => void load()}
          isLoading={isLoading}
          className="self-start sm:self-auto rounded-2xl"
        >
          <span className="font-semibold text-xs">Refresh</span>
        </Button>
      </div>

      {error && (
        <div className="flex items-center justify-between rounded-2xl border border-rose-200 dark:border-rose-900/50 bg-rose-50 dark:bg-rose-950/20 px-5 py-4 text-sm text-rose-700 dark:text-rose-400">
          <span className="font-medium">
            <strong>API Error:</strong> {error}
          </span>
          <Button variant="secondary" size="sm" onClick={() => void load()} className="rounded-full">
            Retry
          </Button>
        </div>
      )}

      {/* Summary cards */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        {summaryCards.map((card) => (
          <button
            key={card.id}
            type="button"
            onClick={() => {
              setStateFilter(card.id);
              setPage(1);
            }}
            className={`rounded-3xl border p-5 text-left shadow-sm transition-all bg-white dark:bg-[#131926] ${
              stateFilter === card.id
                ? 'border-[#FF5B22]'
                : 'border-slate-200/70 dark:border-slate-800 hover:border-slate-300'
            }`}
          >
            <div className="text-xs font-bold uppercase tracking-wider text-slate-400">{card.label}</div>
            <div className="mt-1 text-3xl font-display font-extrabold text-slate-900 dark:text-white">
              {summary ? summary.byState[card.id] : '—'}
            </div>
          </button>
        ))}
      </div>

      {/* Filters */}
      <div className="rounded-3xl border border-slate-200/70 dark:border-slate-800 bg-white dark:bg-[#131926] p-5 shadow-sm space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-mono text-slate-400 uppercase tracking-wider mr-1 font-bold">State:</span>
          {STATE_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                setStateFilter(tab.id);
                setPage(1);
              }}
              className={`px-3 py-1 rounded-xl text-xs font-semibold transition-all whitespace-nowrap ${
                stateFilter === tab.id
                  ? 'bg-[#FF5B22] text-white shadow-sm font-bold'
                  : 'text-slate-600 dark:text-slate-300 bg-slate-100 dark:bg-slate-900 hover:bg-slate-200/80 dark:hover:bg-slate-800 border border-slate-200/60 dark:border-slate-800'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="flex flex-col gap-3 md:flex-row md:items-center">
          <div className="flex items-center gap-2">
            <span className="text-xs font-semibold text-slate-400 uppercase tracking-wider">Issue:</span>
            <select
              value={issueFilter}
              onChange={(e) => {
                setIssueFilter(e.target.value as ReconciliationIssue | 'ALL');
                setPage(1);
              }}
              className="rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200 shadow-sm focus:border-[#FF5B22] focus:outline-none"
            >
              <option value="ALL">All issues</option>
              {(Object.keys(ISSUE_LABELS) as ReconciliationIssue[]).map((issue) => (
                <option key={issue} value={issue}>
                  {ISSUE_LABELS[issue]}
                  {summary ? ` (${summary.byIssue[issue]})` : ''}
                </option>
              ))}
            </select>
          </div>

          <form
            className="flex flex-1 items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              setSearch(searchInput.trim());
              setPage(1);
            }}
          >
            <input
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Search booking ID, payment reference or gateway transaction"
              className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 px-3 py-1.5 text-xs text-slate-700 dark:text-slate-200 focus:border-[#FF5B22] focus:outline-none"
            />
            <Button type="submit" variant="secondary" size="sm" className="rounded-xl">
              Search
            </Button>
          </form>
        </div>
      </div>

      {/* Table */}
      <div className="rounded-3xl border border-slate-200/70 dark:border-slate-800 bg-white dark:bg-[#131926] shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="bg-slate-50/80 dark:bg-slate-900/40 border-b border-slate-100 dark:border-slate-800 text-xs font-bold uppercase tracking-wider text-slate-400">
              <tr>
                <th className="px-6 py-4">State</th>
                <th className="px-6 py-4">Order</th>
                <th className="px-6 py-4">Amount</th>
                <th className="px-6 py-4">Payment</th>
                <th className="px-6 py-4">Discrepancies</th>
                <th className="px-6 py-4">Created</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60">
              {isLoading ? (
                <tr>
                  <td colSpan={6} className="px-6 py-12 text-center text-xs text-slate-500 font-mono">
                    Loading payment records…
                  </td>
                </tr>
              ) : items.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-6 py-12 text-center">
                    <div className="font-bold text-slate-800 dark:text-slate-200 text-sm">No payment records found</div>
                    <div className="text-xs text-slate-400">Try a broader filter or search.</div>
                  </td>
                </tr>
              ) : (
                items.map((item) => (
                  <tr key={item.id} className="align-top hover:bg-slate-50/80 dark:hover:bg-slate-800/40 transition-colors">
                    <td className="px-6 py-4">
                      <Badge label={item.state} variant={stateVariant(item.state)} className="font-mono text-[11px]" />
                      <div className="mt-1 font-mono text-[10px] text-slate-400">{item.bookingStatus}</div>
                    </td>
                    <td className="px-6 py-4">
                      <div className="font-bold text-xs text-slate-900 dark:text-white">{item.eventTitle}</div>
                      <div className="text-[11px] text-slate-500">
                        {item.customerName ?? item.customerEmail} · {item.quantity} × {item.tierName}
                      </div>
                      <div className="font-mono text-[10px] text-slate-400 truncate max-w-xs">#{item.id}</div>
                    </td>
                    <td className="px-6 py-4 font-mono text-xs">
                      <div className="text-slate-900 dark:text-white">{formatMoney(item.amount)}</div>
                      {item.amount !== null && item.amount !== item.expectedAmount && (
                        <div className="text-[10px] text-rose-500">expected {formatMoney(item.expectedAmount)}</div>
                      )}
                    </td>
                    <td className="px-6 py-4 font-mono text-[11px] text-slate-500">
                      <div>{item.paymentMethod ?? '—'}</div>
                      <div className="truncate max-w-[14rem]">ref: {item.paymentReference ?? '—'}</div>
                      <div className="truncate max-w-[14rem]">gw: {item.gatewayTransactionId ?? '—'}</div>
                    </td>
                    <td className="px-6 py-4">
                      {item.issues.length === 0 ? (
                        <span className="text-xs text-slate-400">None</span>
                      ) : (
                        <div className="flex flex-col items-start gap-1">
                          {item.issues.map((issue) => (
                            <Badge key={issue} label={ISSUE_LABELS[issue]} variant="error" className="text-[10px]" />
                          ))}
                          {item.issues.includes('TICKET_COUNT_MISMATCH') && (
                            <span className="font-mono text-[10px] text-slate-400">
                              {item.ticketCount} tickets for {item.quantity} booked
                            </span>
                          )}
                        </div>
                      )}
                    </td>
                    <td className="px-6 py-4 font-mono text-xs text-slate-500 whitespace-nowrap">
                      {formatDate(item.createdAt)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        <div className="flex items-center justify-between border-t border-slate-100 dark:border-slate-800 px-6 py-4 bg-slate-50/50 dark:bg-slate-900/30">
          <div className="text-xs text-slate-500 dark:text-slate-400 font-medium">
            Showing <span className="font-mono font-bold">{items.length}</span> of{' '}
            <span className="font-mono font-bold">{total}</span> payment records
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              disabled={page <= 1 || isLoading}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              className="rounded-2xl"
            >
              Previous
            </Button>
            <span className="text-xs font-mono text-slate-600 dark:text-slate-400 px-2 font-medium">
              Page {page} of {totalPages}
            </span>
            <Button
              variant="secondary"
              size="sm"
              disabled={page >= totalPages || isLoading}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              className="rounded-2xl"
            >
              Next
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

export default PaymentReconciliationView;
