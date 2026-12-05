import React from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, CalendarDays, Store, Users, Wallet } from 'lucide-react';
import {
  Badge, DataTable, EmptyBlock, ErrorState, Loading, money, PartnerCard, StatCard, formatDateTime,
  usePartnerApi,
} from '../../components/partner/PartnerUI';

interface MeResponse {
  partner: any;
  viewer: any;
  events: any[];
  counters: any[];
  subUsers: any[];
  report: any;
  recentBookings: any[];
}

export const PartnerOverview: React.FC = () => {
  const { data, loading, error, reload } = usePartnerApi<MeResponse>('/api/partner/me');

  if (loading && !data) return <Loading label="Loading your partner workspace…" />;
  if (error && !data) return <ErrorState message={error} onRetry={reload} />;
  if (!data) return null;

  const { partner, viewer, events, counters, subUsers, report, recentBookings } = data;
  const isOwner = viewer?.kind === 'partner';

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-[10px] uppercase tracking-widest text-[#D4AF37] font-semibold">Event Partner Console</p>
          <h1 className="font-heading font-extrabold text-2xl sm:text-3xl text-white mt-0.5">
            {partner.organizationName || partner.name}
          </h1>
          <p className="text-[11px] text-gray-500 mt-1">
            Welcome back, {viewer.name}. You are viewing only the events assigned to you.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Badge tone={partner.status === 'active' ? 'green' : 'red'}>{partner.status}</Badge>
          <Badge tone={isOwner ? 'gold' : 'gray'}>{isOwner ? 'Partner owner' : 'Sub-user'}</Badge>
        </div>
      </div>

      {partner.status !== 'active' && (
        <div className="rounded-xl border border-red-500/25 bg-red-500/5 px-4 py-3 text-[11px] text-red-300">
          This partner account is suspended. Data is read-only and counters cannot take new bookings.
        </div>
      )}

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <StatCard label="Revenue" value={money(report.totalRevenue)} tone="gold" hint="Authorized counters only" />
        <StatCard label="Bookings" value={report.totalBookings} hint="Tickets issued through your counters" />
        <StatCard label="Tickets sold" value={report.totalTickets} />
        <StatCard label="Pending payments" value={report.pendingPayments} tone={report.pendingPayments ? 'red' : 'plain'} />
      </div>

      <div className="grid gap-5 xl:grid-cols-3">
        <PartnerCard
          title="My assigned events"
          description={`${events.length} event${events.length === 1 ? '' : 's'} assigned by the Super Admin`}
          actions={<Link to="/partner/events" className="text-[11px] font-semibold text-[#D4AF37] hover:underline">View all</Link>}
          className="xl:col-span-2"
        >
          {events.length === 0 ? (
            <EmptyBlock
              title="No events assigned yet"
              description="A Super Admin must assign events to your partner account before counters or bookings can be created."
            />
          ) : (
            <div className="grid gap-3 sm:grid-cols-2">
              {events.slice(0, 4).map((evt) => (
                <Link
                  key={evt.id}
                  to={`/partner/events?event=${encodeURIComponent(evt.id)}`}
                  className="group rounded-xl border border-white/10 bg-[#0D0D0D] overflow-hidden hover:border-[#D4AF37]/40 transition-colors"
                >
                  <div className="flex gap-3 p-2.5">
                    <div className="w-12 h-14 rounded-lg bg-[#1A1A1A] overflow-hidden shrink-0">
                      {evt.posterUrl ? (
                        <img src={evt.posterUrl} alt="" className="w-full h-full object-cover" loading="lazy" />
                      ) : null}
                    </div>
                    <div className="min-w-0">
                      <p className="text-[11px] font-bold text-white truncate group-hover:text-[#D4AF37]">{evt.title}</p>
                      <p className="text-[10px] text-gray-500 truncate">{evt.venue || 'Venue TBA'}{evt.city ? `, ${evt.city}` : ''}</p>
                      <p className="text-[10px] text-gray-500">{evt.date || 'Date TBA'}</p>
                      <div className="mt-1 flex items-center gap-1.5">
                        <Badge tone={evt.status === 'published' ? 'green' : 'gray'}>{evt.status}</Badge>
                        <span className="text-[9px] text-gray-500">{evt.remainingInventory} left</span>
                      </div>
                    </div>
                  </div>
                </Link>
              ))}
            </div>
          )}
        </PartnerCard>

        <div className="space-y-5">
          <PartnerCard title="Quick actions">
            <div className="space-y-2">
              <Link to="/partner/bookings?new=1" className="flex items-center justify-between rounded-xl border border-white/10 bg-[#0D0D0D] px-3 py-2.5 text-[11px] font-semibold text-gray-200 hover:border-[#D4AF37]/40">
                <span className="flex items-center gap-2"><Wallet className="w-3.5 h-3.5 text-[#D4AF37]" /> Create counter booking</span>
                <ArrowRight className="w-3.5 h-3.5 text-gray-500" />
              </Link>
              {isOwner && (
                <Link to="/partner/counters" className="flex items-center justify-between rounded-xl border border-white/10 bg-[#0D0D0D] px-3 py-2.5 text-[11px] font-semibold text-gray-200 hover:border-[#D4AF37]/40">
                  <span className="flex items-center gap-2"><Store className="w-3.5 h-3.5 text-[#D4AF37]" /> Manage counters</span>
                  <ArrowRight className="w-3.5 h-3.5 text-gray-500" />
                </Link>
              )}
              {isOwner && (
                <Link to="/partner/team" className="flex items-center justify-between rounded-xl border border-white/10 bg-[#0D0D0D] px-3 py-2.5 text-[11px] font-semibold text-gray-200 hover:border-[#D4AF37]/40">
                  <span className="flex items-center gap-2"><Users className="w-3.5 h-3.5 text-[#D4AF37]" /> Invite team member</span>
                  <ArrowRight className="w-3.5 h-3.5 text-gray-500" />
                </Link>
              )}
              <Link to="/partner/reports" className="flex items-center justify-between rounded-xl border border-white/10 bg-[#0D0D0D] px-3 py-2.5 text-[11px] font-semibold text-gray-200 hover:border-[#D4AF37]/40">
                <span className="flex items-center gap-2"><CalendarDays className="w-3.5 h-3.5 text-[#D4AF37]" /> Export reports</span>
                <ArrowRight className="w-3.5 h-3.5 text-gray-500" />
              </Link>
            </div>
          </PartnerCard>

          <div className="grid grid-cols-2 gap-3">
            <StatCard label="Counters" value={counters.length} />
            <StatCard label="Team" value={isOwner ? subUsers.length : 1} />
          </div>
        </div>
      </div>

      <PartnerCard
        title="Recent bookings"
        description="Sales created through your counters and sub-users"
        actions={<Link to="/partner/bookings" className="text-[11px] font-semibold text-[#D4AF37] hover:underline">All bookings</Link>}
      >
        <DataTable
          rows={recentBookings}
          rowKey={(r: any) => r.ticketId}
          empty={<EmptyBlock title="No bookings yet" description="Counter sales will appear here as soon as your team starts booking." />}
          columns={[
            { key: 'ticketId', label: 'Ticket', render: (r: any) => <span className="font-mono text-[10px] text-gray-400">{r.ticketId}</span> },
            { key: 'eventTitle', label: 'Event' },
            { key: 'tierName', label: 'Category' },
            { key: 'quantity', label: 'Qty' },
            { key: 'counterName', label: 'Counter', render: (r: any) => r.counterName || '—' },
            { key: 'subUserName', label: 'Operator', render: (r: any) => r.subUserName || '—' },
            { key: 'totalPaid', label: 'Amount', render: (r: any) => money(r.totalPaid) },
            { key: 'paymentStatus', label: 'Payment', render: (r: any) => <Badge tone={r.paymentStatus === 'paid' ? 'green' : 'gold'}>{r.paymentStatus}</Badge> },
            { key: 'purchasedAt', label: 'Sold at', render: (r: any) => formatDateTime(r.purchasedAt) },
          ]}
        />
      </PartnerCard>
    </div>
  );
};

export default PartnerOverview;
