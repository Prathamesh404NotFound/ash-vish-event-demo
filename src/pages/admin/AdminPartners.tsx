import React, { useMemo, useState } from 'react';
import {
  Building2, CalendarPlus, Edit3, Eye, Plus, Power, Trash2, UserRoundPlus,
} from 'lucide-react';
import { useBooking } from '../../contexts/BookingContext';
import {
  Badge, Checkbox, DataTable, EmptyBlock, ErrorState, Field, GhostButton, Input, Loading, Modal, money,
  PartnerCard, PrimaryButton, Select, StatCard, Textarea, formatDateTime, partnerRequest, usePartnerApi,
} from '../../components/partner/PartnerUI';

interface PartnerRow {
  id: string;
  name: string;
  email: string;
  phone: string;
  organizationName: string;
  notes: string;
  userId: string | null;
  status: 'active' | 'suspended';
  eventIds: string[];
  eventTitles: { id: string; title: string }[];
  permissions: { canAdjustPricing: boolean; canRefund: boolean; canScanTickets: boolean };
  countersCount: number;
  activeCounters: number;
  subUsersCount: number;
  bookingsCount: number;
  ticketsSold: number;
  revenue: number;
  hasAccount: boolean;
  createdAt: string;
}

interface Draft {
  id?: string;
  name: string;
  email: string;
  phone: string;
  organizationName: string;
  notes: string;
  eventIds: string[];
  status: 'active' | 'suspended';
  permissions: { canAdjustPricing: boolean; canRefund: boolean; canScanTickets: boolean };
}

const emptyDraft = (): Draft => ({
  name: '',
  email: '',
  phone: '',
  organizationName: '',
  notes: '',
  eventIds: [],
  status: 'active',
  permissions: { canAdjustPricing: false, canRefund: false, canScanTickets: true },
});

export const AdminPartners: React.FC = () => {
  const { showToast } = useBooking();
  const { data, loading, error, reload } = usePartnerApi<{ partners: PartnerRow[] }>('/api/admin/partners');
  const eventsApi = usePartnerApi<{ events: any[] }>('/api/admin/partners/options/events');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [assigning, setAssigning] = useState<PartnerRow | null>(null);
  const [assignIds, setAssignIds] = useState<string[]>([]);
  const [viewingId, setViewingId] = useState('');
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState('');
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');

  const partners = data?.partners || [];
  const events = eventsApi.data?.events || [];

  const filtered = useMemo(
    () =>
      partners.filter((p) => {
        if (statusFilter && p.status !== statusFilter) return false;
        const needle = search.trim().toLowerCase();
        if (!needle) return true;
        return [p.name, p.email, p.organizationName, ...p.eventTitles.map((e) => e.title)]
          .join(' ')
          .toLowerCase()
          .includes(needle);
      }),
    [partners, search, statusFilter]
  );

  const totals = useMemo(
    () =>
      partners.reduce(
        (acc, p) => ({
          revenue: acc.revenue + (p.revenue || 0),
          tickets: acc.tickets + (p.ticketsSold || 0),
          active: acc.active + (p.status === 'active' ? 1 : 0),
        }),
        { revenue: 0, tickets: 0, active: 0 }
      ),
    [partners]
  );

  const save = async () => {
    if (!draft) return;
    setSaving(true);
    const body = {
      name: draft.name,
      email: draft.email,
      phone: draft.phone,
      organizationName: draft.organizationName,
      notes: draft.notes,
      eventIds: draft.eventIds,
      status: draft.status,
      permissions: draft.permissions,
    };
    const res = draft.id
      ? await partnerRequest(`/api/admin/partners/${draft.id}`, { method: 'PATCH', body })
      : await partnerRequest('/api/admin/partners', { method: 'POST', body });
    setSaving(false);
    if (!res.ok) {
      showToast(res.error || 'Could not save partner.', 'error');
      return;
    }
    showToast(draft.id ? 'Partner updated.' : 'Event Partner created.', 'success');
    setDraft(null);
    await reload();
  };

  const toggleStatus = async (partner: PartnerRow) => {
    setBusyId(partner.id);
    const next = partner.status === 'active' ? 'suspended' : 'active';
    const res = await partnerRequest(`/api/admin/partners/${partner.id}`, { method: 'PATCH', body: { status: next } });
    setBusyId('');
    if (!res.ok) showToast(res.error || 'Could not update partner.', 'error');
    else {
      showToast(next === 'suspended' ? 'Partner suspended — access revoked for the partner and all sub-users.' : 'Partner activated.', 'success');
      await reload();
    }
  };

  const archive = async (partner: PartnerRow) => {
    if (!window.confirm(`Delete Event Partner "${partner.name}"?\n\nAccess is revoked immediately for the partner and every sub-user, and counters/team are deactivated. Sales history and audit logs are retained.`)) return;
    setBusyId(partner.id);
    const res = await partnerRequest(`/api/admin/partners/${partner.id}`, { method: 'DELETE' });
    setBusyId('');
    if (!res.ok) showToast(res.error || 'Could not delete partner.', 'error');
    else {
      showToast('Partner archived and access revoked.', 'success');
      await reload();
    }
  };

  const saveAssignments = async () => {
    if (!assigning) return;
    setSaving(true);
    const res = await partnerRequest(`/api/admin/partners/${assigning.id}/events`, {
      method: 'PUT',
      body: { eventIds: assignIds },
    });
    setSaving(false);
    if (!res.ok) {
      showToast(res.error || 'Could not update assignments.', 'error');
      return;
    }
    const removed = (res.data as any)?.removed || [];
    showToast(
      removed.length
        ? `Assignments saved. ${removed.length} event(s) revoked and dependent counters deactivated.`
        : 'Event assignments saved.',
      'success'
    );
    setAssigning(null);
    await reload();
  };

  if (loading && !data) return <Loading label="Loading Event Partners…" />;
  if (error && !data) return <ErrorState message={error} onRetry={reload} />;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-heading font-extrabold text-2xl text-white flex items-center gap-2">
            <Building2 className="w-5 h-5 text-[#D4AF37]" /> Event Partners
          </h1>
          <p className="text-[11px] text-gray-500 mt-1">
            Create partner accounts, assign events, and monitor their counters, team and sales. Partners only ever see
            the events you assign here.
          </p>
        </div>
        <PrimaryButton onClick={() => setDraft(emptyDraft())}>
          <Plus className="w-3.5 h-3.5" /> New Event Partner
        </PrimaryButton>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <StatCard label="Partners" value={partners.length} />
        <StatCard label="Active" value={totals.active} tone="green" />
        <StatCard label="Tickets sold" value={totals.tickets} />
        <StatCard label="Partner revenue" value={money(totals.revenue)} tone="gold" />
      </div>

      <PartnerCard>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            placeholder="Search partners, email or event"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="sm:max-w-xs"
          />
          <Select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} className="sm:max-w-[160px]">
            <option value="">All statuses</option>
            <option value="active">Active</option>
            <option value="suspended">Suspended</option>
          </Select>
          <span className="text-[10px] text-gray-500">{filtered.length} partner(s)</span>
        </div>
      </PartnerCard>

      <PartnerCard title="All event partners">
        <DataTable
          rows={filtered}
          rowKey={(p) => p.id}
          empty={<EmptyBlock title="No Event Partners yet" description="Create a partner account and assign the events they may operate." />}
          columns={[
            {
              key: 'name',
              label: 'Partner',
              render: (p) => (
                <div>
                  <p className="font-semibold text-white text-[11px]">{p.name}</p>
                  <p className="text-[10px] text-gray-500">{p.email}</p>
                  {p.organizationName && <p className="text-[9px] text-gray-600">{p.organizationName}</p>}
                </div>
              ),
            },
            {
              key: 'status',
              label: 'Status',
              render: (p) => (
                <div className="flex flex-col gap-1">
                  <Badge tone={p.status === 'active' ? 'green' : 'red'}>{p.status}</Badge>
                  {!p.hasAccount && <Badge tone="gold">Invite pending</Badge>}
                </div>
              ),
            },
            {
              key: 'events',
              label: 'Events',
              render: (p) =>
                p.eventTitles.length === 0 ? (
                  <span className="text-gray-600">None</span>
                ) : (
                  <span className="text-[10px]">
                    {p.eventTitles.slice(0, 2).map((e) => e.title).join(', ')}
                    {p.eventTitles.length > 2 ? ` +${p.eventTitles.length - 2}` : ''}
                  </span>
                ),
            },
            { key: 'countersCount', label: 'Counters', render: (p) => `${p.activeCounters}/${p.countersCount} active` },
            { key: 'subUsersCount', label: 'Team' },
            { key: 'bookingsCount', label: 'Bookings' },
            { key: 'revenue', label: 'Revenue', render: (p) => money(p.revenue) },
            {
              key: 'actions',
              label: 'Actions',
              render: (p) => (
                <div className="flex items-center gap-1.5">
                  <button onClick={() => setViewingId(p.id)} className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-gray-300" title="View partner">
                    <Eye className="w-3.5 h-3.5" />
                  </button>
                  <button
                    onClick={() => {
                      setAssigning(p);
                      setAssignIds(p.eventIds);
                    }}
                    className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-gray-300"
                    title="Assign events"
                  >
                    <CalendarPlus className="w-3.5 h-3.5" />
                  </button>
                  <button
                    onClick={() => setDraft({
                      id: p.id,
                      name: p.name,
                      email: p.email,
                      phone: p.phone,
                      organizationName: p.organizationName,
                      notes: p.notes,
                      eventIds: p.eventIds,
                      status: p.status,
                      permissions: p.permissions,
                    })}
                    className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-gray-300"
                    title="Edit partner"
                  >
                    <Edit3 className="w-3.5 h-3.5" />
                  </button>
                  <button
                    onClick={() => toggleStatus(p)}
                    disabled={busyId === p.id}
                    className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-gray-300 disabled:opacity-40"
                    title={p.status === 'active' ? 'Suspend partner' : 'Activate partner'}
                  >
                    <Power className="w-3.5 h-3.5" />
                  </button>
                  <button
                    onClick={() => archive(p)}
                    disabled={busyId === p.id}
                    className="p-1.5 rounded-lg bg-red-500/10 hover:bg-red-500/20 text-red-400 disabled:opacity-40"
                    title="Delete partner"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ),
            },
          ]}
        />
      </PartnerCard>

      {draft && (
        <Modal title={draft.id ? 'Edit Event Partner' : 'New Event Partner'} onClose={() => setDraft(null)} wide>
          <div className="space-y-3">
            <div className="grid sm:grid-cols-2 gap-3">
              <Field label="Partner name">
                <Input value={draft.name} maxLength={120} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
              </Field>
              <Field label="Sign-in email" hint={draft.id ? 'Email cannot be changed after creation.' : 'Links automatically if the account exists.'}>
                <Input type="email" value={draft.email} disabled={Boolean(draft.id)} onChange={(e) => setDraft({ ...draft, email: e.target.value })} />
              </Field>
            </div>
            <div className="grid sm:grid-cols-3 gap-3">
              <Field label="Organization">
                <Input value={draft.organizationName} maxLength={160} onChange={(e) => setDraft({ ...draft, organizationName: e.target.value })} />
              </Field>
              <Field label="Phone">
                <Input value={draft.phone} maxLength={30} onChange={(e) => setDraft({ ...draft, phone: e.target.value })} />
              </Field>
              <Field label="Status">
                <Select value={draft.status} onChange={(e) => setDraft({ ...draft, status: e.target.value as 'active' | 'suspended' })}>
                  <option value="active">Active</option>
                  <option value="suspended">Suspended</option>
                </Select>
              </Field>
            </div>

            <Field label="Assigned events" hint="Partners can only see and operate the events selected here.">
              <div className="grid sm:grid-cols-2 gap-1.5 rounded-lg border border-white/10 bg-[#0D0D0D] p-2.5 max-h-44 overflow-y-auto">
                {events.length === 0 ? (
                  <p className="text-[10px] text-gray-500">No events exist yet.</p>
                ) : (
                  events.map((evt) => (
                    <Checkbox
                      key={evt.id}
                      label={`${evt.title}${evt.status !== 'published' ? ` (${evt.status})` : ''}`}
                      checked={draft.eventIds.includes(evt.id)}
                      onChange={(checked) =>
                        setDraft({
                          ...draft,
                          eventIds: checked ? [...draft.eventIds, evt.id] : draft.eventIds.filter((id) => id !== evt.id),
                        })
                      }
                    />
                  ))
                )}
              </div>
            </Field>

            <Field label="Partner-level permissions">
              <div className="grid sm:grid-cols-3 gap-1.5 rounded-lg border border-white/10 bg-[#0D0D0D] p-2.5">
                <Checkbox label="Price adjustments" checked={draft.permissions.canAdjustPricing} onChange={(v) => setDraft({ ...draft, permissions: { ...draft.permissions, canAdjustPricing: v } })} />
                <Checkbox label="Refunds / cancellations" checked={draft.permissions.canRefund} onChange={(v) => setDraft({ ...draft, permissions: { ...draft.permissions, canRefund: v } })} />
                <Checkbox label="Ticket scanning" checked={draft.permissions.canScanTickets} onChange={(v) => setDraft({ ...draft, permissions: { ...draft.permissions, canScanTickets: v } })} />
              </div>
            </Field>

            <Field label="Internal notes">
              <Textarea value={draft.notes} maxLength={1000} onChange={(e) => setDraft({ ...draft, notes: e.target.value })} placeholder="Contract, contact person, settlement terms…" />
            </Field>

            {!draft.id && (
              <p className="text-[10px] text-gray-500">
                If no Ash-vish account exists for this email yet, the partner links automatically the first time they sign
                in with it. Ask them to create an account and then open <span className="text-gray-300">/partner</span>.
              </p>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <GhostButton onClick={() => setDraft(null)}>Cancel</GhostButton>
              <PrimaryButton onClick={save} loading={saving} disabled={draft.name.trim().length < 2 || !draft.email}>
                {draft.id ? 'Save changes' : 'Create partner'}
              </PrimaryButton>
            </div>
          </div>
        </Modal>
      )}

      {assigning && (
        <Modal title={`Assign events — ${assigning.name}`} onClose={() => setAssigning(null)} wide>
          <div className="space-y-3">
            <p className="text-[11px] text-gray-400">
              Unchecking an event revokes access immediately: dependent counters are deactivated and the event is removed
              from every sub-user.
            </p>
            <div className="grid sm:grid-cols-2 gap-1.5 rounded-lg border border-white/10 bg-[#0D0D0D] p-2.5 max-h-72 overflow-y-auto">
              {events.map((evt) => (
                <Checkbox
                  key={evt.id}
                  label={`${evt.title}${evt.status !== 'published' ? ` (${evt.status})` : ''}`}
                  checked={assignIds.includes(evt.id)}
                  onChange={(checked) =>
                    setAssignIds(checked ? [...assignIds, evt.id] : assignIds.filter((id) => id !== evt.id))
                  }
                />
              ))}
            </div>
            <div className="flex justify-end gap-2">
              <GhostButton onClick={() => setAssigning(null)}>Cancel</GhostButton>
              <PrimaryButton onClick={saveAssignments} loading={saving}>Save assignments</PrimaryButton>
            </div>
          </div>
        </Modal>
      )}

      {viewingId && <PartnerDetailModal partnerId={viewingId} onClose={() => setViewingId('')} />}
    </div>
  );
};

const PartnerDetailModal: React.FC<{ partnerId: string; onClose: () => void }> = ({ partnerId, onClose }) => {
  const { data, loading, error, reload } = usePartnerApi<any>(`/api/admin/partners/${encodeURIComponent(partnerId)}`);
  const activityApi = usePartnerApi<{ activity: any[] }>(
    `/api/admin/partners/activity?partnerId=${encodeURIComponent(partnerId)}&limit=20`
  );
  const partner = data?.partner;
  const report = partner?.report;

  return (
    <Modal title={partner?.name || 'Event Partner'} onClose={onClose} wide>
      {loading && !data ? (
        <Loading />
      ) : error ? (
        <ErrorState message={error} onRetry={reload} />
      ) : partner ? (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={partner.status === 'active' ? 'green' : 'red'}>{partner.status}</Badge>
            <span className="text-[11px] text-gray-400">{partner.email}</span>
            {partner.phone && <span className="text-[11px] text-gray-500">· {partner.phone}</span>}
            {!partner.userId && <Badge tone="gold">Invite pending</Badge>}
          </div>

          {report && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              <StatCard label="Bookings" value={report.totalBookings} />
              <StatCard label="Tickets" value={report.totalTickets} />
              <StatCard label="Revenue" value={money(report.totalRevenue)} tone="gold" />
              <StatCard label="Pending" value={report.pendingPayments} />
            </div>
          )}

          <PartnerCard title="Assigned events">
            {partner.events.length === 0 ? (
              <p className="text-[11px] text-gray-500">No events assigned.</p>
            ) : (
              <ul className="space-y-1.5">
                {partner.events.map((e: any) => (
                  <li key={e.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-white/10 bg-[#0D0D0D] px-3 py-2 text-[11px]">
                    <span className="text-white">{e.title}</span>
                    <span className="text-gray-500">{e.date || 'TBA'} · {e.venue || 'Venue TBA'} · {e.remainingInventory} left</span>
                  </li>
                ))}
              </ul>
            )}
          </PartnerCard>

          <div className="grid gap-4 lg:grid-cols-2">
            <PartnerCard title={`Counters (${partner.counters.length})`}>
              {partner.counters.length === 0 ? (
                <p className="text-[11px] text-gray-500">No counters created.</p>
              ) : (
                <ul className="space-y-1.5">
                  {partner.counters.map((c: any) => (
                    <li key={c.id} className="rounded-lg border border-white/10 bg-[#0D0D0D] px-3 py-2 text-[11px]">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-white">{c.name} <span className="text-gray-500 font-mono">({c.code})</span></span>
                        <Badge tone={c.status === 'active' ? 'green' : 'red'}>{c.status}</Badge>
                      </div>
                      <p className="text-[10px] text-gray-500 mt-0.5">{c.location || 'No location'} · {c.paymentMethods.join(', ')}</p>
                    </li>
                  ))}
                </ul>
              )}
            </PartnerCard>

            <PartnerCard title={`Team (${partner.subUsers.length})`}>
              {partner.subUsers.length === 0 ? (
                <p className="text-[11px] text-gray-500">No sub-users.</p>
              ) : (
                <ul className="space-y-1.5">
                  {partner.subUsers.map((s: any) => (
                    <li key={s.id} className="rounded-lg border border-white/10 bg-[#0D0D0D] px-3 py-2 text-[11px]">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-white">{s.name}</span>
                        <Badge tone={s.status === 'active' ? 'green' : 'red'}>{s.status}</Badge>
                      </div>
                      <p className="text-[10px] text-gray-500">{s.email} · {s.counterIds.length} counter(s)</p>
                    </li>
                  ))}
                </ul>
              )}
            </PartnerCard>
          </div>

          <PartnerCard title="Recent partner bookings">
            <DataTable
              rows={partner.recentBookings || []}
              rowKey={(r: any) => r.ticketId}
              empty={<EmptyBlock title="No partner bookings yet" />}
              columns={[
                { key: 'ticketId', label: 'Ticket', render: (r: any) => <span className="font-mono text-[10px]">{r.ticketId}</span> },
                { key: 'eventTitle', label: 'Event' },
                { key: 'counterName', label: 'Counter' },
                { key: 'subUserName', label: 'Operator', render: (r: any) => r.subUserName || '—' },
                { key: 'quantity', label: 'Qty' },
                { key: 'totalPaid', label: 'Amount', render: (r: any) => money(r.totalPaid) },
                { key: 'purchasedAt', label: 'Sold at', render: (r: any) => formatDateTime(r.purchasedAt) },
              ]}
            />
          </PartnerCard>

          <PartnerCard title="Recent partner activity">
            <DataTable
              rows={activityApi.data?.activity || []}
              rowKey={(e: any) => e.id || `${e.action}-${e.timestamp}`}
              empty={<EmptyBlock title="No activity recorded" />}
              columns={[
                { key: 'action', label: 'Action', render: (e: any) => <span className="text-white font-semibold">{e.action}</span> },
                { key: 'actorRole', label: 'Actor', render: (e: any) => <Badge tone={e.actorRole === 'super_admin' ? 'gold' : 'gray'}>{e.actorRole}</Badge> },
                { key: 'entityType', label: 'Entity', render: (e: any) => e.entityType || '—' },
                { key: 'timestamp', label: 'When', render: (e: any) => formatDateTime(e.timestamp) },
              ]}
            />
          </PartnerCard>

          <p className="text-[10px] text-gray-500 flex items-center gap-1.5">
            <UserRoundPlus className="w-3 h-3" /> Sub-users and counters are managed by the partner. Administrators manage assignments and account status.
          </p>
        </div>
      ) : null}
    </Modal>
  );
};

export default AdminPartners;
