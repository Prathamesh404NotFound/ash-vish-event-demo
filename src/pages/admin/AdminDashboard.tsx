import React, { useEffect, useState, useRef, useCallback } from 'react';
import { TrendingUp, Ticket, Sparkles, ShieldCheck, Users, Calendar, ArrowRight, IndianRupee, AlertCircle, RefreshCw, Clock } from 'lucide-react';
import { useBooking } from '../../contexts/BookingContext';
import { useNavigate } from 'react-router-dom';

interface ReportData {
  summary: { totalRevenue: number; totalRefunded: number; totalOrders: number; totalTickets: number };
  revenueByEvent: { eventId: string; title: string; revenue: number; netRevenue: number; orders: number; tickets: number }[];
  revenueByDate: { date: string; revenue: number; orders: number }[];
  attendanceVsCapacity: { eventId: string; title: string; capacity: number; sold: number; checkedIn: number }[];
  channels: Record<string, number>;
  bySubUser?: Record<string, { tickets: number; amount: number } | number>;
}

/** Auto-refresh interval in milliseconds. Dashboard polls for fresh data
 *  every 30 seconds so gate scans, new bookings, and cancellations appear
 *  without requiring a manual page refresh. */
const AUTO_REFRESH_MS = 30_000;

export const AdminDashboard: React.FC = () => {
  const { events, allTickets, fetchReports } = useBooking();
  const navigate = useNavigate();

  const [report, setReport] = useState<ReportData | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  // When set, the whole dashboard (server report + local fallbacks) is scoped
  // to a single event; empty string = all events.
  const [reportEventId, setReportEventId] = useState('');
  const refreshTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const mountedRef = useRef(true);
  // Stale-response guard: only the latest request may write state, so a slow
  // response for the previous event filter can't overwrite the current one.
  const loadSeqRef = useRef(0);

  const loadData = useCallback(async (isBackground = false) => {
    const seq = ++loadSeqRef.current;
    if (isBackground) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }
    setError(null);
    try {
      const data = await fetchReports({ eventId: reportEventId || undefined });
      if (seq !== loadSeqRef.current || !mountedRef.current) return; // superseded
      setReport(data);
      setLastUpdated(new Date());
    } catch (err: any) {
      if (seq !== loadSeqRef.current || !mountedRef.current) return;
      setError(err.message || "Failed to load real-time reports.");
    } finally {
      if (seq === loadSeqRef.current && mountedRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [fetchReports, reportEventId]);

  // The dashboard opens on the newest event instead of an aggregate across
  // every show; "All Events" in the filter is one click away. Applied once so
  // the choice is never overridden after the admin picks something.
  const latestEvent = React.useMemo(() => {
    if (events.length === 0) return null;
    const stamp = (evt: any) => {
      const parsed = Date.parse(String(evt?.date || evt?.createdAt || ''));
      return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
    };
    return events.reduce((newest, evt) => (stamp(evt) > stamp(newest) ? evt : newest), events[0]);
  }, [events]);
  const defaultEventAppliedRef = useRef(false);
  useEffect(() => {
    if (defaultEventAppliedRef.current || !latestEvent) return;
    defaultEventAppliedRef.current = true;
    setReportEventId(latestEvent.id);
  }, [latestEvent]);

  // Self-heal: drop the filter if the selected event was deleted so the select
  // doesn't render blank and the dashboard stops querying a ghost id.
  useEffect(() => {
    if (reportEventId && events.length > 0 && !events.some((e) => e.id === reportEventId)) {
      setReportEventId('');
    }
  }, [events, reportEventId]);

  // Initial load
  useEffect(() => {
    mountedRef.current = true;
    loadData(false);
    return () => { mountedRef.current = false; };
  }, [loadData]);

  // Auto-refresh every 30s (background, no full loading flash)
  useEffect(() => {
    refreshTimerRef.current = setInterval(() => {
      loadData(true);
    }, AUTO_REFRESH_MS);
    return () => {
      if (refreshTimerRef.current) clearInterval(refreshTimerRef.current);
    };
  }, [loadData]);

  // Manual refresh triggers an immediate background update
  const handleManualRefresh = useCallback(() => {
    loadData(true);
  }, [loadData]);

  // Format "last updated" as relative time
  const formatLastUpdated = (): string => {
    if (!lastUpdated) return '';
    const diffMs = Date.now() - lastUpdated.getTime();
    if (diffMs < 5000) return 'Just now';
    if (diffMs < 60_000) return `${Math.floor(diffMs / 1000)}s ago`;
    if (diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)}m ago`;
    return lastUpdated.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  };

  // Live KPI Calculations — all fallbacks derive from allTickets (RTDB tickets
  // collection) so they match the attendees roster when the server report is
  // unavailable. Non-deleted, non-cancelled, non-refunded, non-void tickets
  // with a non-pending paymentStatus are considered "active & paid".
  // When an event filter is active, the fallbacks are scoped to that event so
  // they stay consistent with the server report.
  const scopedTickets = React.useMemo(
    () => (reportEventId ? allTickets.filter((t) => t?.eventId === reportEventId) : allTickets),
    [allTickets, reportEventId]
  );
  const activeTickets = scopedTickets.filter(t => {
    const s = String(t?.status || '').toLowerCase();
    return s !== 'deleted' && s !== 'cancelled' && s !== 'refunded' && s !== 'void';
  });
  const paidTickets = activeTickets.filter(t => String(t?.paymentStatus || '').toLowerCase() !== 'pending');

  const totalRevenue = report?.summary?.totalRevenue ??
    paidTickets.reduce((sum, t) => sum + (t.totalPaid || 0), 0);
  // Tickets Sold: server report is authoritative; local fallback counts active
  // ticket records directly (one pass per ticket record), because the operational
  // ticket store (RTDB) treats each issued pass as its own ticket record.
  const ticketsSold = report?.summary?.totalTickets ??
    // Fallback: same semantics as the server report — sum per-record quantity
    // (bulk counter orders store N passes on one record), excluding
    // deleted/cancelled/refunded/void tickets.
    activeTickets.reduce((sum, t) => sum + (Number((t as any).quantity) || 1), 0);

  // Checked-In: count tickets with scannedAt set (same logic as the backend report).
  const checkedInCount = report?.attendanceVsCapacity?.reduce((sum, item) => sum + (item.checkedIn || 0), 0) ??
    activeTickets.filter(t => (t as any).scannedAt).length;

  // Pending Collection: sum of amountDue for active but unpaid (pending) tickets.
  const pendingCollection = report?.summary?.pendingCollection ??
    activeTickets
      .filter(t => String(t?.paymentStatus || '').toLowerCase() === 'pending')
      .reduce((sum, t) => sum + (Number((t as any).amountDue) || 0), 0);

  // 12-Day Sales Velocity Chart Data Generation
  // Use UTC dates throughout so the chart matches the backend's UTC-based
  // purchasedAt grouping, regardless of the user's local timezone.
  const chartData = React.useMemo(() => {
    const dataPoints: { dateLabel: string; displayLabel: string; revenue: number; orders: number }[] = [];
    const revenueMap = new Map<string, { revenue: number; orders: number }>();

    if (report?.revenueByDate) {
      report.revenueByDate.forEach((item) => {
        // item.date is already a YYYY-MM-DD string from the backend.
        revenueMap.set(item.date, { revenue: item.revenue, orders: item.orders });
      });
    }

    // Anchor to UTC midnight of today so the 12-day window aligns with
    // the backend's UTC-based date keys from purchasedAt.slice(0,10).
    const todayUtcStr = new Date().toISOString().split('T')[0];
    const [utcYear, utcMonth, utcDay] = todayUtcStr.split('-').map(Number);

    for (let i = 11; i >= 0; i--) {
      const d = new Date(Date.UTC(utcYear, utcMonth - 1, utcDay - i));
      const dateStr = d.toISOString().split('T')[0];
      const match = revenueMap.get(dateStr);
      const dayLabel = d.toLocaleDateString([], { month: 'short', day: 'numeric', timeZone: 'UTC' });
      dataPoints.push({
        dateLabel: dateStr,
        displayLabel: dayLabel,
        revenue: match ? match.revenue : 0,
        orders: match ? match.orders : 0
      });
    }

    return dataPoints;
  }, [report?.revenueByDate]);

  const maxRevenue = Math.max(...chartData.map(d => d.revenue), 1000);

  // Live Event Portfolio — scoped to the selected event when a filter is active.
  const portfolioEvents = React.useMemo(
    () => (reportEventId ? events.filter((e) => e.id === reportEventId) : events.slice(0, 3)),
    [events, reportEventId]
  );

  // Total refund amount for summary (derived from tickets when report unavailable).
  const totalRefunded = report?.summary?.totalRefunded ??
    scopedTickets
      .filter(t => { const s = String(t?.status || '').toLowerCase(); return s === 'refunded' || s === 'void'; })
      .reduce((sum, t) => sum + (Number((t as any).refundAmount) || Number(t.totalPaid) || 0), 0);
  const netRevenue = totalRevenue - totalRefunded;

  return (
    <div className="space-y-8 max-w-6xl mx-auto" id="admin-executive-dashboard">
      {/* Header Banner */}
      <div className="p-6 md:p-8 rounded-3xl bg-gradient-to-r from-[#1C1C1C] via-[#141414] to-[#0D0D0D] border border-white/10 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-6 shadow-2xl">
        <div>
          <span className="px-2.5 py-0.5 rounded text-[10px] font-extrabold uppercase tracking-wider bg-[#D4AF37]/10 text-[#D4AF37] border border-[#D4AF37]/20">
            SYSTEM OVERVIEW
          </span>
          <h1 className="font-heading font-extrabold text-2xl md:text-3xl text-white mt-1 flex items-center gap-2">
            <ShieldCheck className="w-8 h-8 text-[#D4AF37]" />
            <span>Admin Executive Dashboard</span>
          </h1>
          <p className="text-gray-400 text-xs md:text-sm mt-1">
            Realtime revenue analytics, active shows, gate throughput, and system metrics.
          </p>
        </div>

        <div className="flex items-center gap-3 flex-shrink-0">
          {/* Event filter */}
          <div className="flex items-center gap-2 bg-white/5 border border-white/10 rounded-lg px-2.5 py-2 text-xs text-gray-300">
            <Calendar className="w-3 h-3 text-[#D4AF37]" />
            <select
              value={reportEventId}
              onChange={(e) => setReportEventId(e.target.value)}
              className="bg-transparent text-white text-xs focus:outline-none cursor-pointer"
              aria-label="Filter dashboard by event"
            >
              <option value="">All Events</option>
              {events.map((evt) => (
                <option key={evt.id} value={evt.id}>
                  {evt.title}
                </option>
              ))}
            </select>
          </div>
          {/* Last updated indicator */}
          {lastUpdated && !loading && (
            <div className="flex items-center gap-1.5 text-[10px] text-gray-500 bg-white/5 border border-white/10 px-2.5 py-1.5 rounded-lg">
              <Clock className="w-3 h-3" />
              <span>Updated {formatLastUpdated()}</span>
              {refreshing && <span className="w-1.5 h-1.5 rounded-full bg-[#D4AF37] animate-pulse" />}
            </div>
          )}
          <button
            onClick={handleManualRefresh}
            disabled={refreshing}
            className="p-3 rounded-2xl bg-white/5 border border-white/10 text-gray-300 hover:text-white hover:bg-white/10 transition-all disabled:opacity-50"
            title="Refresh dashboard"
          >
            <RefreshCw className={`w-4 h-4 ${refreshing ? 'animate-spin' : ''}`} />
          </button>
          <button
            onClick={() => navigate('/admin/events')}
            className="py-3 px-5 rounded-2xl bg-[#D4AF37] hover:bg-[#E3C456] text-black font-extrabold text-xs flex items-center gap-2 transition-all"
          >
            <span>Manage Events ({events.length})</span>
            <ArrowRight className="w-4 h-4 stroke-[2.5]" />
          </button>
        </div>
      </div>

      {error && (
        <div className="p-4 rounded-xl bg-red-500/10 border border-red-500/30 text-red-400 text-xs flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span className="flex-1">{error}</span>
          <button onClick={handleManualRefresh} className="text-red-300 hover:text-red-200 font-bold underline cursor-pointer">
            Retry
          </button>
        </div>
      )}

      {/* Metrics Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 md:gap-6">
        {/* Card 1: Total Gross Revenue */}
        <div className="p-5 md:p-6 rounded-3xl bg-[#141414] border border-white/10 space-y-2 relative overflow-hidden">
          <span className="text-xs font-bold text-gray-400 uppercase tracking-wider block">Total Gross Revenue</span>
          <span className="font-heading font-extrabold text-2xl md:text-3xl text-white block">
            {loading ? (
              <span className="inline-block w-24 h-8 bg-white/10 rounded-lg animate-pulse" />
            ) : `₹${totalRevenue.toLocaleString()}`
            }
          </span>
          <span className="text-xs text-emerald-400 flex items-center gap-1 font-semibold">
            <TrendingUp className="w-3.5 h-3.5" /> Real-time aggregate
          </span>
        </div>

        {/* Card 2: Tickets Sold */}
        <div className="p-5 md:p-6 rounded-3xl bg-[#141414] border border-white/10 space-y-2 relative overflow-hidden">
          <span className="text-xs font-bold text-gray-400 uppercase tracking-wider block">Tickets Sold</span>
          <span className="font-heading font-extrabold text-2xl md:text-3xl text-[#D4AF37] block">
            {loading ? (
              <span className="inline-block w-16 h-8 bg-white/10 rounded-lg animate-pulse" />
            ) : ticketsSold
            }
          </span>
          <span className="text-xs text-gray-400 block">passes issued across shows</span>
        </div>

        {/* Card 3: Checked-In */}
        <div className="p-5 md:p-6 rounded-3xl bg-[#141414] border border-white/10 space-y-2 relative overflow-hidden">
          <span className="text-xs font-bold text-gray-400 uppercase tracking-wider block">Checked-In</span>
          <span className="font-heading font-extrabold text-2xl md:text-3xl text-white block">
            {loading ? (
              <span className="inline-block w-16 h-8 bg-white/10 rounded-lg animate-pulse" />
            ) : checkedInCount
            }
          </span>
          <span className="text-xs text-purple-400 font-semibold block">
            {ticketsSold > 0 ? `${((checkedInCount / ticketsSold) * 100).toFixed(1)}% attendance rate` : "No tickets sold"}
          </span>
        </div>

        {/* Card 4: Net Revenue (after refunds) */}
        <div className="p-5 md:p-6 rounded-3xl bg-[#141414] border border-white/10 space-y-2 relative overflow-hidden">
          <span className="text-xs font-bold text-gray-400 uppercase tracking-wider block">Net Revenue</span>
          <span className="font-heading font-extrabold text-2xl md:text-3xl text-emerald-400 block">
            {loading ? (
              <span className="inline-block w-24 h-8 bg-white/10 rounded-lg animate-pulse" />
            ) : `₹${netRevenue.toLocaleString()}`
            }
          </span>
          <span className="text-xs text-gray-400 block">
            {totalRefunded > 0 ? `₹${totalRefunded.toLocaleString()} refunded` : 'No refunds processed'}
          </span>
        </div>
      </div>

      {/* Summary Row: Pending + Orders + Refunded */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="p-4 rounded-2xl bg-[#141414] border border-white/5 flex items-center gap-3">
          <div className="p-2 rounded-xl bg-amber-500/10">
            <IndianRupee className="w-4 h-4 text-amber-400" />
          </div>
          <div>
            <p className="text-[10px] font-bold text-gray-400 uppercase tracking-wider">Pending Collection</p>
            <p className="text-sm font-extrabold text-amber-400">
              {loading ? '...' : `₹${pendingCollection.toLocaleString()}`}
            </p>
          </div>
        </div>
        <div className="p-4 rounded-2xl bg-[#141414] border border-white/5 flex items-center gap-3">
          <div className="p-2 rounded-xl bg-[#D4AF37]/10">
            <Ticket className="w-4 h-4 text-[#D4AF37]" />
          </div>
          <div>
            <p className="text-[10px] font-bold text-gray-400 uppercase tracking-wider">Total Orders</p>
            <p className="text-sm font-extrabold text-white">
              {loading ? '...' : (report?.summary?.totalOrders ?? 0)}
            </p>
          </div>
        </div>
        <div className="p-4 rounded-2xl bg-[#141414] border border-white/5 flex items-center gap-3">
          <div className="p-2 rounded-xl bg-red-500/10">
            <AlertCircle className="w-4 h-4 text-red-400" />
          </div>
          <div>
            <p className="text-[10px] font-bold text-gray-400 uppercase tracking-wider">Refunded</p>
            <p className="text-sm font-extrabold text-red-400">
              {loading ? '...' : `₹${totalRefunded.toLocaleString()}`}
            </p>
          </div>
        </div>
      </div>

      {/* Sales Velocity Chart */}
      <div className="bg-[#141414] border border-white/10 rounded-3xl p-6 space-y-4">
        <div className="flex items-center justify-between">
          <h3 className="font-heading font-bold text-lg text-white flex items-center gap-2">
            <Sparkles className="w-5 h-5 text-[#D4AF37]" />
            <span>12-Day Ticket Sales Velocity</span>
          </h3>
          <span className="text-[10px] uppercase font-bold tracking-widest text-gray-400 bg-white/5 border border-white/10 px-2.5 py-1 rounded-lg hidden sm:block">
            Daily Revenue Track
          </span>
        </div>

        {loading ? (
          <div className="h-48 w-full bg-[#1C1C1C] rounded-2xl border border-white/5 flex items-center justify-center text-xs text-gray-500">
            <RefreshCw className="w-6 h-6 animate-spin text-[#D4AF37]" />
            <span className="ml-2">Loading chart data…</span>
          </div>
        ) : (
          <div className="h-48 w-full bg-[#1C1C1C] rounded-2xl p-4 md:p-6 flex items-end justify-between gap-2 md:gap-3 border border-white/5">
            {chartData.map((day, idx) => {
              const percentage = (day.revenue / maxRevenue) * 100;
              return (
                <div key={idx} className="flex-1 flex flex-col items-center gap-2 h-full justify-end group relative min-w-0">
                  {/* Tooltip on hover */}
                  <div className="absolute bottom-full mb-2 bg-[#090909] border border-white/15 px-2.5 py-1.5 rounded-lg text-[9px] font-mono text-[#D4AF37] pointer-events-none opacity-0 group-hover:opacity-100 transition-all duration-150 shadow-xl whitespace-nowrap z-10">
                    <p className="font-bold text-white mb-0.5">{day.displayLabel}</p>
                    <p>Rev: ₹{day.revenue.toLocaleString()}</p>
                    <p className="text-gray-400">Orders: {day.orders}</p>
                  </div>

                  <div
                    className="w-full bg-[#D4AF37] rounded-t-lg transition-all duration-300 hover:bg-[#E3C456]"
                    style={{ height: `${percentage > 0 ? Math.max(percentage, 4) : 2}%` }}
                  />
                  <span className="text-[9px] text-gray-400 font-medium whitespace-nowrap hidden sm:block">{day.displayLabel}</span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Sub-User Breakdown */}
      <div className="p-6 rounded-3xl bg-[#141414] border border-white/10 space-y-4">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Users className="w-5 h-5 text-[#D4AF37]" />
            <div>
              <h2 className="font-heading font-extrabold text-lg text-white">Counter Operator Performance</h2>
              <p className="text-[10px] text-gray-500">Calculated from attendee ticket records, not shift totals.</p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleManualRefresh}
            disabled={refreshing}
            className="px-3 py-2 rounded-xl bg-white/5 border border-white/10 text-gray-300 hover:text-white hover:bg-white/10 disabled:opacity-50 transition-all flex items-center gap-2 text-xs font-bold"
            title="Refresh operator performance"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            <span className="hidden sm:inline">Refresh</span>
          </button>
        </div>
        {report?.bySubUser && Object.keys(report.bySubUser).length > 0 ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {Object.entries(report.bySubUser as Record<string, { tickets: number; amount: number } | number>).map(([name, metrics]) => {
              const ticketCount = typeof metrics === 'number' ? 0 : Number(metrics.tickets || 0);
              const salesAmount = typeof metrics === 'number' ? metrics : Number(metrics.amount || 0);
              return (
                <div key={name} className="p-4 rounded-2xl bg-[#1C1C1C] border border-white/5 space-y-1 hover:border-[#D4AF37]/30 transition-all">
                  <p className="text-[10px] font-bold text-gray-400 uppercase tracking-widest truncate">{name}</p>
                  <p className="text-xl font-black text-[#D4AF37]">{ticketCount} ticket{ticketCount === 1 ? '' : 's'}</p>
                  <p className="text-xs text-gray-300">Sales: ₹{salesAmount.toLocaleString()}</p>
                </div>
              );
            })}
          </div>
        ) : (
          <p className="text-xs text-gray-500 text-center py-6">No counter-issued attendee tickets found.</p>
        )}
      </div>

      {/* Quick Event Summary Table */}
      <div className="p-6 rounded-3xl bg-[#141414] border border-white/10 space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="font-heading font-extrabold text-lg text-white">Live Event Portfolio</h2>
          <button
            onClick={() => navigate('/admin/events')}
            className="text-xs font-bold text-[#D4AF37] hover:underline"
          >
            View All
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
          {portfolioEvents.map((e) => (
            <div key={e.id} className="p-4 rounded-2xl bg-[#1C1C1C] border border-white/5 space-y-2 hover:border-[#D4AF37]/30 transition-all">
              <img src={e.posterUrl} alt={e.title} className="w-full h-28 rounded-xl object-cover" loading="lazy" />
              <h3 className="font-bold text-sm text-white truncate">{e.title}</h3>
              <p className="text-xs text-gray-400 truncate">{e.city} • {e.date}</p>
              <div className="pt-2 border-t border-white/5 flex justify-between text-xs">
                <span className="text-gray-400">Starting Price:</span>
                <span className="font-bold text-[#D4AF37]">₹{e.startingPrice}</span>
              </div>
            </div>
          ))}
        </div>

        {portfolioEvents.length === 0 && !loading && (
          <p className="text-xs text-gray-500 text-center py-6">No events found.</p>
        )}
      </div>
    </div>
  );
};
