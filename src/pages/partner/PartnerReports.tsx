import React, { useMemo, useState } from 'react';
import {
  Badge, DataTable, EmptyBlock, ErrorState, ExportButton, Field, GhostButton, Input, Loading, money,
  PartnerCard, PrimaryButton, Select, StatCard, usePartnerApi,
} from '../../components/partner/PartnerUI';

export const PartnerReports: React.FC = () => {
  const meApi = usePartnerApi<{ events: any[] }>('/api/partner/events');
  const [eventId, setEventId] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [applied, setApplied] = useState({ eventId: '', dateFrom: '', dateTo: '' });

  const query = useMemo(() => {
    const qs = new URLSearchParams();
    if (applied.eventId) qs.set('eventId', applied.eventId);
    if (applied.dateFrom) qs.set('dateFrom', applied.dateFrom);
    if (applied.dateTo) qs.set('dateTo', applied.dateTo);
    return qs.toString();
  }, [applied]);

  const { data, loading, error, reload } = usePartnerApi<any>(`/api/partner/reports?${query}`);
  const report = data?.report;
  const events = meApi.data?.events || [];

  const breakdown = (rows: any[], label: string, firstKey = 'label') => (
    <PartnerCard title={label}>
      <DataTable
        rows={rows || []}
        rowKey={(r: any) => r.key || r.date || r.month}
        empty={<EmptyBlock title="No data" description="No sales recorded for this selection." />}
        columns={[
          { key: 'label', label: 'Name', render: (r: any) => r[firstKey] || '—' },
          { key: 'bookings', label: 'Bookings' },
          { key: 'tickets', label: 'Tickets' },
          { key: 'revenue', label: 'Revenue', render: (r: any) => money(r.revenue) },
        ]}
      />
    </PartnerCard>
  );

  const csvHeaders = ['Date', 'Bookings', 'Tickets', 'Revenue'];
  const csvRows = (report?.daily || []).map((d: any) => [d.date, d.bookings, d.tickets, d.revenue]);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-heading font-extrabold text-2xl text-white">Reports & Analytics</h1>
          <p className="text-[11px] text-gray-500 mt-1">
            Calculated only from bookings taken at your counters and sub-user channels.
          </p>
        </div>
        <div className="flex gap-2">
          <ExportButton headers={csvHeaders} rows={csvRows} baseName="partner-daily-sales" />
          <ExportButton headers={csvHeaders} rows={csvRows} baseName="partner-daily-sales" format="excel" />
        </div>
      </div>

      <PartnerCard
        title="Report period"
        actions={
          <>
            <GhostButton onClick={() => { setEventId(''); setDateFrom(''); setDateTo(''); setApplied({ eventId: '', dateFrom: '', dateTo: '' }); }}>Reset</GhostButton>
            <PrimaryButton onClick={() => setApplied({ eventId, dateFrom, dateTo })}>Run report</PrimaryButton>
          </>
        }
      >
        <div className="grid sm:grid-cols-3 gap-2.5">
          <Field label="Event">
            <Select value={eventId} onChange={(e) => setEventId(e.target.value)}>
              <option value="">All my events</option>
              {events.map((e: any) => <option key={e.id} value={e.id}>{e.title}</option>)}
            </Select>
          </Field>
          <Field label="From">
            <Input type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} />
          </Field>
          <Field label="To">
            <Input type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} />
          </Field>
        </div>
      </PartnerCard>

      {loading && !data ? (
        <Loading label="Building report…" />
      ) : error ? (
        <ErrorState message={error} onRetry={reload} />
      ) : report ? (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
            <StatCard label="Tickets sold" value={report.totalTickets} />
            <StatCard label="Bookings" value={report.totalBookings} />
            <StatCard label="Revenue" value={money(report.totalRevenue)} tone="gold" />
            <StatCard label="Pending payments" value={report.pendingPayments} tone={report.pendingPayments ? 'red' : 'plain'} />
            <StatCard label="Cancelled" value={report.cancelledBookings} />
          </div>

          <div className="grid gap-5 lg:grid-cols-2">
            {breakdown(report.byEvent, 'Event-wise revenue')}
            {breakdown(report.byCounter, 'Counter-wise revenue')}
            {breakdown(report.bySubUser, 'Sub-user performance')}
            {breakdown(report.byPaymentMethod, 'Payment method breakdown')}
          </div>

          <div className="grid gap-5 lg:grid-cols-2">
            <PartnerCard title="Daily sales">
              <DataTable
                rows={report.daily || []}
                rowKey={(d: any) => d.date}
                empty={<EmptyBlock title="No daily sales" />}
                columns={[
                  { key: 'date', label: 'Date' },
                  { key: 'bookings', label: 'Bookings' },
                  { key: 'tickets', label: 'Tickets' },
                  { key: 'revenue', label: 'Revenue', render: (d: any) => money(d.revenue) },
                ]}
              />
            </PartnerCard>
            <PartnerCard title="Monthly sales">
              <DataTable
                rows={report.monthly || []}
                rowKey={(d: any) => d.month}
                empty={<EmptyBlock title="No monthly sales" />}
                columns={[
                  { key: 'month', label: 'Month' },
                  { key: 'bookings', label: 'Bookings' },
                  { key: 'tickets', label: 'Tickets' },
                  { key: 'revenue', label: 'Revenue', render: (d: any) => money(d.revenue) },
                ]}
              />
            </PartnerCard>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-[10px] text-gray-500">
            <Badge>Scope</Badge>
            <span>
              {report.byEvent.length === 0
                ? 'No authorized sales in this period.'
                : `${report.byEvent.length} event(s) · ${report.byCounter.length} counter(s) · generated ${new Date(data.generatedAt).toLocaleString('en-IN')}`}
            </span>
          </div>
        </>
      ) : null}

      <p className="text-[10px] text-gray-500">
        CSV and Excel exports are supported. PDF reports are not generated by this platform.
      </p>
    </div>
  );
};

export default PartnerReports;
