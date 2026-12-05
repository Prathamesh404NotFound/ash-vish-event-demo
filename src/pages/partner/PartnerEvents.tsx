import React, { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { CalendarDays, MapPin, Ticket } from 'lucide-react';
import {
  Badge, DataTable, EmptyBlock, ErrorState, Loading, Modal, money, PartnerCard, StatCard,
  formatDateTime, usePartnerApi,
} from '../../components/partner/PartnerUI';

interface EventRow {
  id: string;
  title: string;
  status: string;
  date: string;
  time: string;
  venue: string;
  city: string;
  posterUrl: string;
  ticketTiers: any[];
  totalInventory: number;
  remainingInventory: number;
  totalCapacity: number;
  counterLocation: string;
  counterTimingText: string;
  counterContactPhone: string;
}

export const PartnerEvents: React.FC = () => {
  const [params, setParams] = useSearchParams();
  const { data, loading, error, reload } = usePartnerApi<{ events: EventRow[] }>('/api/partner/events');
  const [selected, setSelected] = useState<EventRow | null>(null);
  const focusedId = params.get('event');
  const focused = (data?.events || []).find((e) => e.id === focusedId) || null;

  if (loading && !data) return <Loading label="Loading assigned events…" />;
  if (error && !data) return <ErrorState message={error} onRetry={reload} />;

  const events = data?.events || [];

  return (
    <div className="space-y-5">
      <div>
        <h1 className="font-heading font-extrabold text-2xl text-white">My Assigned Events</h1>
        <p className="text-[11px] text-gray-500 mt-1">
          Read-only view. Only events explicitly assigned by the Super Admin appear here; event creation, pricing and
          publishing stay with the platform administrator.
        </p>
      </div>

      {events.length === 0 ? (
        <PartnerCard>
          <EmptyBlock
            title="No events assigned"
            description="Your account has no event assignments yet. Contact the platform administrator to get events assigned."
          />
        </PartnerCard>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {events.map((evt) => {
            const sold = Math.max(0, (evt.totalInventory || 0) - (evt.remainingInventory || 0));
            const pct = evt.totalInventory > 0 ? Math.min(100, Math.round((sold / evt.totalInventory) * 100)) : 0;
            return (
              <PartnerCard key={evt.id}>
                <div className="flex gap-3">
                  <div className="w-16 h-20 rounded-lg bg-[#1A1A1A] overflow-hidden shrink-0">
                    {evt.posterUrl ? <img src={evt.posterUrl} alt="" className="w-full h-full object-cover" loading="lazy" /> : null}
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-bold text-white truncate">{evt.title}</p>
                    <p className="text-[10px] text-gray-500 flex items-center gap-1 mt-0.5">
                      <CalendarDays className="w-3 h-3" /> {evt.date || 'Date TBA'} {evt.time ? `· ${evt.time}` : ''}
                    </p>
                    <p className="text-[10px] text-gray-500 flex items-center gap-1 mt-0.5">
                      <MapPin className="w-3 h-3" /> {evt.venue || 'Venue TBA'}{evt.city ? `, ${evt.city}` : ''}
                    </p>
                    <div className="mt-1.5 flex items-center gap-1.5">
                      <Badge tone={evt.status === 'published' ? 'green' : evt.status === 'sold_out' ? 'gold' : 'gray'}>{evt.status}</Badge>
                      <Badge>{evt.ticketTiers.length} categories</Badge>
                    </div>
                  </div>
                </div>

                <div className="mt-3">
                  <div className="flex items-center justify-between text-[10px] text-gray-500">
                    <span>{sold} sold</span>
                    <span>{evt.remainingInventory} available</span>
                  </div>
                  <div className="mt-1 h-1.5 rounded-full bg-white/5 overflow-hidden">
                    <div className="h-full bg-[#D4AF37]" style={{ width: `${pct}%` }} />
                  </div>
                </div>

                <button
                  onClick={() => {
                    setSelected(evt);
                    setParams({ event: evt.id }, { replace: true });
                  }}
                  className="mt-3 w-full rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-[11px] font-semibold text-gray-200 py-2"
                >
                  View details
                </button>
              </PartnerCard>
            );
          })}
        </div>
      )}

      {(selected || focused) && (
        <EventDetailModal
          eventId={(selected || focused)!.id}
          fallback={selected || focused}
          onClose={() => {
            setSelected(null);
            if (focusedId) setParams({}, { replace: true });
          }}
        />
      )}
    </div>
  );
};

const EventDetailModal: React.FC<{ eventId: string; fallback: EventRow; onClose: () => void }> = ({ eventId, fallback, onClose }) => {
  const { data, loading, error, reload } = usePartnerApi<any>(`/api/partner/events/${encodeURIComponent(eventId)}`);
  const evt = data?.event || fallback;
  const report = data?.report;

  return (
    <Modal title={evt.title} onClose={onClose} wide>
      {loading && !data ? (
        <Loading />
      ) : error ? (
        <ErrorState message={error} onRetry={reload} />
      ) : (
        <div className="space-y-4">
          <div className="flex flex-wrap gap-2 text-[10px] text-gray-400">
            <Badge tone={evt.status === 'published' ? 'green' : 'gray'}>{evt.status}</Badge>
            <span className="flex items-center gap-1"><CalendarDays className="w-3 h-3" /> {evt.date} {evt.time}</span>
            <span className="flex items-center gap-1"><MapPin className="w-3 h-3" /> {evt.venue}{evt.city ? `, ${evt.city}` : ''}</span>
          </div>

          {report && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              <StatCard label="Bookings" value={report.totalBookings} />
              <StatCard label="Tickets" value={report.totalTickets} />
              <StatCard label="Revenue" value={money(report.totalRevenue)} tone="gold" />
              <StatCard label="Pending" value={report.pendingPayments} tone={report.pendingPayments ? 'red' : 'plain'} />
            </div>
          )}

          <PartnerCard title="Ticket categories & availability">
            <DataTable
              rows={evt.ticketTiers || []}
              rowKey={(t: any, i: number) => t.id || String(i)}
              empty={<EmptyBlock title="No ticket categories" description="The administrator has not configured ticket categories yet." />}
              columns={[
                { key: 'name', label: 'Category', render: (t: any) => <span className="font-semibold text-white">{t.name}</span> },
                { key: 'price', label: 'Price', render: (t: any) => money(t.price) },
                { key: 'totalInventory', label: 'Total' },
                { key: 'remainingInventory', label: 'Remaining', render: (t: any) => <span className={t.remainingInventory > 0 ? 'text-emerald-400' : 'text-red-400'}>{t.remainingInventory}</span> },
                { key: 'countAs', label: 'Counts as', render: (t: any) => `${t.countAs || 1} person${(t.countAs || 1) === 1 ? '' : 's'}` },
              ]}
            />
          </PartnerCard>

          {data?.counters?.length > 0 && (
            <PartnerCard title="Your counters on this event">
              <DataTable
                rows={data.counters}
                rowKey={(c: any) => c.id}
                columns={[
                  { key: 'name', label: 'Counter' },
                  { key: 'code', label: 'Code', render: (c: any) => <span className="font-mono text-[10px]">{c.code}</span> },
                  { key: 'location', label: 'Location', render: (c: any) => c.location || '—' },
                  { key: 'status', label: 'Status', render: (c: any) => <Badge tone={c.status === 'active' ? 'green' : 'red'}>{c.status}</Badge> },
                  { key: 'paymentMethods', label: 'Payments', render: (c: any) => c.paymentMethods.join(', ') },
                ]}
              />
            </PartnerCard>
          )}

          {(evt.counterLocation || evt.counterTimingText || evt.counterContactPhone) && (
            <PartnerCard title="Operational information">
              <dl className="grid sm:grid-cols-2 gap-3 text-[11px]">
                {evt.counterLocation && <div><dt className="text-gray-500 text-[10px] uppercase">Counter location</dt><dd>{evt.counterLocation}</dd></div>}
                {evt.counterTimingText && <div><dt className="text-gray-500 text-[10px] uppercase">Counter timing</dt><dd>{evt.counterTimingText}</dd></div>}
                {evt.counterContactPhone && <div><dt className="text-gray-500 text-[10px] uppercase">Contact</dt><dd>{evt.counterContactPhone}</dd></div>}
                <div><dt className="text-gray-500 text-[10px] uppercase">Capacity</dt><dd>{evt.totalCapacity || evt.totalInventory || 0}</dd></div>
              </dl>
            </PartnerCard>
          )}

          {report && report.byCounter.length > 0 && (
            <PartnerCard title="Counter performance">
              <DataTable
                rows={report.byCounter}
                rowKey={(r: any) => r.key}
                columns={[
                  { key: 'label', label: 'Counter' },
                  { key: 'bookings', label: 'Bookings' },
                  { key: 'tickets', label: 'Tickets' },
                  { key: 'revenue', label: 'Revenue', render: (r: any) => money(r.revenue) },
                ]}
              />
            </PartnerCard>
          )}

          {data?.report && (
            <p className="text-[10px] text-gray-500 flex items-center gap-1">
              <Ticket className="w-3 h-3" /> Sales figures are calculated from your authorized counters only.
            </p>
          )}
        </div>
      )}
    </Modal>
  );
};

export default PartnerEvents;
