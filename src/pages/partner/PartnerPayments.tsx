import React, { useMemo, useState } from 'react';
import { Lock } from 'lucide-react';
import {
  Badge, DataTable, EmptyBlock, ErrorState, ExportButton, Field, GhostButton, Loading, money, PartnerCard,
  PrimaryButton, Select, StatCard, formatDateTime, usePartnerApi,
} from '../../components/partner/PartnerUI';

export const PartnerPayments: React.FC = () => {
  const [method, setMethod] = useState('');
  const [status, setStatus] = useState('');
  const [applied, setApplied] = useState({ method: '', status: '' });

  const query = useMemo(() => {
    const qs = new URLSearchParams();
    if (applied.method) qs.set('paymentMethod', applied.method);
    if (applied.status) qs.set('paymentStatus', applied.status);
    return qs.toString();
  }, [applied]);

  const { data, loading, error, reload } = usePartnerApi<any>(`/api/partner/payments?${query}`);
  const payments = data?.payments || [];
  const summary = data?.summary;

  const headers = ['Ticket', 'Booking', 'Event', 'Amount', 'Method', 'Status', 'Reference', 'Counter', 'Operator', 'Paid at'];
  const rows = payments.map((p: any) => [
    p.ticketId, p.bookingId, p.eventTitle, p.amount, p.method, p.status, p.reference, p.counterName, p.subUserName, formatDateTime(p.paidAt),
  ]);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-heading font-extrabold text-2xl text-white">Payment Records</h1>
          <p className="text-[11px] text-gray-500 mt-1">Read-only collection ledger for your counters.</p>
        </div>
        <div className="flex gap-2">
          <ExportButton headers={headers} rows={rows} baseName="partner-payments" />
          <ExportButton headers={headers} rows={rows} baseName="partner-payments" format="excel" />
        </div>
      </div>

      {summary && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <StatCard label="Collected" value={money(summary.totalCollected)} tone="gold" />
          <StatCard label="Pending payments" value={summary.pendingPayments} tone={summary.pendingPayments ? 'red' : 'plain'} />
          {(summary.byMethod || []).slice(0, 2).map((m: any) => (
            <StatCard key={m.key} label={`${m.label} collected`} value={money(m.revenue)} hint={`${m.bookings} payments`} />
          ))}
        </div>
      )}

      <PartnerCard
        title="Filters"
        actions={
          <>
            <GhostButton onClick={() => { setMethod(''); setStatus(''); setApplied({ method: '', status: '' }); }}>Reset</GhostButton>
            <PrimaryButton onClick={() => setApplied({ method, status })}>Apply</PrimaryButton>
          </>
        }
      >
        <div className="grid sm:grid-cols-2 gap-2.5">
          <Field label="Payment method">
            <Select value={method} onChange={(e) => setMethod(e.target.value)}>
              <option value="">All methods</option>
              {['cash', 'upi', 'card', 'bank_transfer', 'other'].map((m) => <option key={m} value={m}>{m}</option>)}
            </Select>
          </Field>
          <Field label="Payment status">
            <Select value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="">All</option>
              <option value="paid">Paid</option>
              <option value="pending">Pending</option>
              <option value="partial">Partial</option>
              <option value="refunded">Refunded</option>
            </Select>
          </Field>
        </div>
      </PartnerCard>

      <PartnerCard title="Transactions" description={`${payments.length} payment record${payments.length === 1 ? '' : 's'}`}>
        {loading && !data ? (
          <Loading />
        ) : error ? (
          <ErrorState message={error} onRetry={reload} />
        ) : (
          <DataTable
            rows={payments}
            rowKey={(p: any) => p.ticketId}
            empty={<EmptyBlock title="No payment records" description="Payments taken at your counters will be listed here." />}
            columns={[
              { key: 'ticketId', label: 'Ticket', render: (p: any) => <span className="font-mono text-[10px]">{p.ticketId}</span> },
              { key: 'eventTitle', label: 'Event' },
              { key: 'amount', label: 'Amount', render: (p: any) => <span className="font-semibold text-white">{money(p.amount)}</span> },
              { key: 'method', label: 'Method', render: (p: any) => <Badge>{p.method}</Badge> },
              { key: 'status', label: 'Status', render: (p: any) => <Badge tone={p.status === 'paid' ? 'green' : 'gold'}>{p.status}</Badge> },
              { key: 'reference', label: 'Reference', render: (p: any) => <span className="font-mono text-[9px] text-gray-500">{p.reference}</span> },
              { key: 'counterName', label: 'Counter', render: (p: any) => p.counterName || '—' },
              { key: 'subUserName', label: 'Operator', render: (p: any) => p.subUserName || '—' },
              { key: 'paidAt', label: 'Collected', render: (p: any) => formatDateTime(p.paidAt) },
            ]}
          />
        )}
      </PartnerCard>

      <p className="text-[10px] text-gray-500 flex items-center gap-1.5">
        <Lock className="w-3 h-3" />
        Partners cannot mark payments successful, edit amounts, or issue refunds. Those actions require administrator authorization.
      </p>
    </div>
  );
};

export default PartnerPayments;
