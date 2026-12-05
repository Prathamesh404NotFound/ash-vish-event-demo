import React, { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { CheckCircle2, Filter, Plus, Ticket } from 'lucide-react';
import { useBooking } from '../../contexts/BookingContext';
import {
  Badge, DataTable, EmptyBlock, ErrorState, ExportButton, Field, GhostButton, Input, Loading, Modal, money,
  PartnerCard, PrimaryButton, Select, StatCard, formatDateTime, partnerRequest, usePartnerApi,
} from '../../components/partner/PartnerUI';

const emptyFilters = {
  eventId: '',
  counterId: '',
  subUserId: '',
  tierName: '',
  paymentMethod: '',
  paymentStatus: '',
  status: '',
  dateFrom: '',
  dateTo: '',
  search: '',
};

export const PartnerBookings: React.FC = () => {
  const { showToast } = useBooking();
  const [params, setParams] = useSearchParams();
  const [filters, setFilters] = useState({ ...emptyFilters });
  const [applied, setApplied] = useState({ ...emptyFilters });

  const meApi = usePartnerApi<{ events: any[]; counters: any[]; subUsers: any[]; viewer: any }>('/api/partner/me');
  const query = useMemo(() => {
    const qs = new URLSearchParams();
    Object.entries(applied).forEach(([k, v]) => { if (v) qs.set(k, String(v)); });
    qs.set('limit', '500');
    return qs.toString();
  }, [applied]);
  const { data, loading, error, reload } = usePartnerApi<any>(`/api/partner/bookings?${query}`);

  const events = meApi.data?.events || [];
  const counters = meApi.data?.counters || [];
  const subUsers = meApi.data?.subUsers || [];
  const rows = data?.bookings || [];
  const report = data?.report;

  const counterOptions = counters.filter((c) => !filters.eventId || c.eventIds.includes(filters.eventId));

  const exportRows = rows.map((r: any) => [
    r.ticketId,
    r.bookingId,
    r.eventTitle,
    r.tierName,
    r.quantity,
    r.attendeeName,
    r.attendeePhone,
    r.attendeeEmail,
    r.counterName,
    r.subUserName,
    formatDateTime(r.purchasedAt),
    r.paymentMethod,
    r.paymentStatus,
    r.transactionRef,
    r.status,
    r.totalPaid,
    r.amountDue,
  ]);
  const exportHeaders = [
    'Ticket ID', 'Booking ID', 'Event', 'Category', 'Quantity', 'Customer', 'Phone', 'Email',
    'Counter', 'Operator', 'Booked at', 'Payment method', 'Payment status', 'Transaction ref', 'Status', 'Amount paid', 'Amount due',
  ];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-heading font-extrabold text-2xl text-white">Bookings & Sales</h1>
          <p className="text-[11px] text-gray-500 mt-1">
            Every sale taken at your counters. Other partners' bookings are never included.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <ExportButton headers={exportHeaders} rows={exportRows} baseName="partner-bookings" />
          <ExportButton headers={exportHeaders} rows={exportRows} baseName="partner-bookings" format="excel" />
          <PrimaryButton onClick={() => setParams({ new: '1' })}>
            <Plus className="w-3.5 h-3.5" /> New booking
          </PrimaryButton>
        </div>
      </div>

      {report && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <StatCard label="Bookings" value={report.totalBookings} />
          <StatCard label="Tickets" value={report.totalTickets} />
          <StatCard label="Revenue" value={money(report.totalRevenue)} tone="gold" />
          <StatCard label="Pending payment" value={report.pendingPayments} tone={report.pendingPayments ? 'red' : 'plain'} />
        </div>
      )}

      <PartnerCard title="Filters" description="All filters are applied server-side within your scope">
        <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
          <Field label="Event">
            <Select value={filters.eventId} onChange={(e) => setFilters({ ...filters, eventId: e.target.value, counterId: '' })}>
              <option value="">All events</option>
              {events.map((e) => <option key={e.id} value={e.id}>{e.title}</option>)}
            </Select>
          </Field>
          <Field label="Counter">
            <Select value={filters.counterId} onChange={(e) => setFilters({ ...filters, counterId: e.target.value })}>
              <option value="">All counters</option>
              {counterOptions.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </Select>
          </Field>
          <Field label="Operator">
            <Select value={filters.subUserId} onChange={(e) => setFilters({ ...filters, subUserId: e.target.value })}>
              <option value="">All operators</option>
              {subUsers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </Select>
          </Field>
          <Field label="Ticket category">
            <Select value={filters.tierName} onChange={(e) => setFilters({ ...filters, tierName: e.target.value })}>
              <option value="">All categories</option>
              {Array.from(new Set(events.flatMap((e: any) => (e.ticketTiers || []).map((t: any) => t.name)))).map((name: any) => (
                <option key={name} value={name}>{name}</option>
              ))}
            </Select>
          </Field>
          <Field label="Payment method">
            <Select value={filters.paymentMethod} onChange={(e) => setFilters({ ...filters, paymentMethod: e.target.value })}>
              <option value="">All methods</option>
              {['cash', 'upi', 'card', 'bank_transfer', 'other', 'walkin_cash'].map((m) => <option key={m} value={m}>{m}</option>)}
            </Select>
          </Field>
          <Field label="Payment status">
            <Select value={filters.paymentStatus} onChange={(e) => setFilters({ ...filters, paymentStatus: e.target.value })}>
              <option value="">All</option>
              <option value="paid">Paid</option>
              <option value="pending">Pending</option>
              <option value="partial">Partial</option>
              <option value="refunded">Refunded</option>
            </Select>
          </Field>
          <Field label="From">
            <Input type="date" value={filters.dateFrom} onChange={(e) => setFilters({ ...filters, dateFrom: e.target.value })} />
          </Field>
          <Field label="To">
            <Input type="date" value={filters.dateTo} onChange={(e) => setFilters({ ...filters, dateTo: e.target.value })} />
          </Field>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Input
            placeholder="Search ticket, booking, customer or reference"
            value={filters.search}
            onChange={(e) => setFilters({ ...filters, search: e.target.value })}
            className="sm:max-w-xs"
          />
          <PrimaryButton onClick={() => setApplied({ ...filters })}>
            <Filter className="w-3.5 h-3.5" /> Apply
          </PrimaryButton>
          <GhostButton onClick={() => { setFilters({ ...emptyFilters }); setApplied({ ...emptyFilters }); }}>Reset</GhostButton>
          <span className="text-[10px] text-gray-500">{rows.length} record{rows.length === 1 ? '' : 's'}</span>
        </div>
      </PartnerCard>

      <PartnerCard title="Bookings">
        {loading && !data ? (
          <Loading />
        ) : error ? (
          <ErrorState message={error} onRetry={reload} />
        ) : (
          <DataTable
            rows={rows}
            rowKey={(r: any) => r.ticketId}
            empty={<EmptyBlock title="No bookings match" description="Try widening the date range or clearing filters." />}
            columns={[
              {
                key: 'ticketId',
                label: 'Booking',
                render: (r: any) => (
                  <div>
                    <p className="font-mono text-[10px] text-gray-300">{r.ticketId}</p>
                    <p className="font-mono text-[9px] text-gray-600">{r.bookingId}</p>
                  </div>
                ),
              },
              { key: 'eventTitle', label: 'Event' },
              { key: 'tierName', label: 'Category' },
              { key: 'quantity', label: 'Qty' },
              {
                key: 'attendeeName',
                label: 'Customer',
                render: (r: any) => (
                  <div>
                    <p>{r.attendeeName || '—'}</p>
                    <p className="text-[9px] text-gray-500">{r.attendeePhone}</p>
                  </div>
                ),
              },
              { key: 'counterName', label: 'Counter', render: (r: any) => r.counterName || '—' },
              { key: 'subUserName', label: 'Operator', render: (r: any) => r.subUserName || '—' },
              { key: 'purchasedAt', label: 'Booked', render: (r: any) => formatDateTime(r.purchasedAt) },
              { key: 'paymentMethod', label: 'Method', render: (r: any) => <Badge>{r.paymentMethod}</Badge> },
              {
                key: 'totalPaid',
                label: 'Amount',
                render: (r: any) => (
                  <div>
                    <p className="font-semibold text-white">{money(r.totalPaid)}</p>
                    {r.amountDue > 0 && <p className="text-[9px] text-red-400">due {money(r.amountDue)}</p>}
                  </div>
                ),
              },
              {
                key: 'paymentStatus',
                label: 'Payment',
                render: (r: any) => <Badge tone={r.paymentStatus === 'paid' ? 'green' : 'gold'}>{r.paymentStatus}</Badge>,
              },
              { key: 'status', label: 'Status', render: (r: any) => <Badge tone={r.status === 'cancelled' || r.status === 'void' ? 'red' : 'gray'}>{r.status}</Badge> },
            ]}
          />
        )}
      </PartnerCard>

      <p className="text-[10px] text-gray-500">
        Payment records are read-only. Marking payments as paid, refunds and cancellations require platform administrator authorization.
      </p>

      {params.get('new') === '1' && (
        <NewBookingModal
          events={events}
          counters={counters}
          onClose={() => {
            params.delete('new');
            setParams(params, { replace: true });
          }}
          onCreated={() => { void reload(); }}
        />
      )}
    </div>
  );
};

const NewBookingModal: React.FC<{
  events: any[];
  counters: any[];
  onClose: () => void;
  onCreated: () => void;
}> = ({ events, counters, onClose, onCreated }) => {
  const { showToast } = useBooking();
  const [eventId, setEventId] = useState(events[0]?.id || '');
  const [counterId, setCounterId] = useState('');
  const [tierId, setTierId] = useState('');
  const [quantity, setQuantity] = useState(1);
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [method, setMethod] = useState('cash');
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<any>(null);

  const event = events.find((e) => e.id === eventId);
  const eventCounters = counters.filter((c) => c.status === 'active' && c.eventIds.includes(eventId));
  const counter = eventCounters.find((c) => c.id === counterId) || eventCounters[0];
  const tiers = event?.ticketTiers || [];
  const tier = tiers.find((t: any) => t.id === tierId) || tiers[0];
  const methods = counter?.paymentMethods || ['cash'];
  const total = (Number(tier?.price) || 0) * quantity;

  const submit = async () => {
    if (!counter) {
      showToast('Create an active counter for this event first.', 'error');
      return;
    }
    setSaving(true);
    const res = await partnerRequest('/api/partner/bookings', {
      method: 'POST',
      body: {
        eventId,
        counterId: counter.id,
        tierId: tier?.id,
        quantity,
        attendeeName: name,
        attendeePhone: phone,
        attendeeEmail: email,
        paymentMethod: method,
      },
    });
    setSaving(false);
    if (!res.ok) {
      showToast(res.error || 'Could not create the booking.', 'error');
      return;
    }
    setResult(res.data);
    showToast('Booking created.', 'success');
    onCreated();
  };

  return (
    <Modal title={result ? 'Booking created' : 'Create counter booking'} onClose={onClose} wide>
      {result?.ticket ? (
        <div className="space-y-3 text-center py-3">
          <CheckCircle2 className="w-10 h-10 text-emerald-400 mx-auto" />
          <p className="text-sm font-bold text-white">Ticket issued</p>
          <p className="font-mono text-xs text-[#D4AF37]">{result.ticket.ticketNumber}</p>
          <p className="text-[11px] text-gray-400">
            {result.ticket.tierName} · Qty {result.ticket.quantity} · {money(result.ticket.totalPaid)}
          </p>
          <div className="flex justify-center gap-2 pt-2">
            <a
              href={result.ticket.passSlug?.id ? `/pass/${result.ticket.passSlug.id}` : `/pass/${result.ticket.id}`}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-2 rounded-lg bg-[#D4AF37] text-black text-[11px] font-bold px-3 py-2"
            >
              <Ticket className="w-3.5 h-3.5" /> Open pass
            </a>
            <GhostButton onClick={onClose}>Done</GhostButton>
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          <div className="grid sm:grid-cols-2 gap-3">
            <Field label="Event">
              <Select
                value={eventId}
                onChange={(e) => { setEventId(e.target.value); setCounterId(''); setTierId(''); }}
              >
                {events.map((e) => <option key={e.id} value={e.id}>{e.title}</option>)}
              </Select>
            </Field>
            <Field label="Counter">
              <Select value={counter?.id || ''} onChange={(e) => setCounterId(e.target.value)}>
                {eventCounters.length === 0 && <option value="">No active counter for this event</option>}
                {eventCounters.map((c: any) => <option key={c.id} value={c.id}>{c.name} ({c.code})</option>)}
              </Select>
            </Field>
          </div>
          <div className="grid sm:grid-cols-2 gap-3">
            <Field label="Ticket category">
              <Select value={tier?.id || ''} onChange={(e) => setTierId(e.target.value)}>
                {tiers.map((t: any) => (
                  <option key={t.id} value={t.id} disabled={t.remainingInventory <= 0}>
                    {t.name} — ₹{t.price} ({t.remainingInventory} left)
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Quantity">
              <Input type="number" min={1} max={50} value={quantity} onChange={(e) => setQuantity(Math.max(1, Math.min(50, Number(e.target.value) || 1)))} />
            </Field>
          </div>
          <div className="grid sm:grid-cols-3 gap-3">
            <Field label="Customer name">
              <Input value={name} onChange={(e) => setName(e.target.value)} />
            </Field>
            <Field label="Phone">
              <Input value={phone} onChange={(e) => setPhone(e.target.value)} />
            </Field>
            <Field label="Email">
              <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
            </Field>
          </div>
          <Field label="Payment method">
            <Select value={methods.includes(method) ? method : methods[0]} onChange={(e) => setMethod(e.target.value)}>
              {methods.map((m: string) => <option key={m} value={m}>{m}</option>)}
            </Select>
          </Field>
          <div className="flex items-center justify-between rounded-lg bg-[#0D0D0D] border border-white/10 px-3 py-2 text-[11px]">
            <span className="text-gray-400">Amount to collect</span>
            <span className="font-bold text-[#D4AF37]">{money(total)}</span>
          </div>
          <div className="flex justify-end gap-2 pt-1">
            <GhostButton onClick={onClose}>Cancel</GhostButton>
            <PrimaryButton
              onClick={submit}
              loading={saving}
              disabled={!eventId || !counter || !tier || name.trim().length < 2 || (tier?.remainingInventory || 0) < quantity}
            >
              Create booking
            </PrimaryButton>
          </div>
        </div>
      )}
    </Modal>
  );
};

export default PartnerBookings;
