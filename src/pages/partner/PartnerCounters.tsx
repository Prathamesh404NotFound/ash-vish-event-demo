import React, { useEffect, useMemo, useState } from 'react';
import { Edit3, Plus, Power, Store, Trash2 } from 'lucide-react';
import {
  Badge, Checkbox, DataTable, EmptyBlock, ErrorState, Field, GhostButton, Input, Loading, Modal, money,
  PartnerCard, PrimaryButton, Select, StatCard, Textarea, partnerRequest, usePartnerApi,
} from '../../components/partner/PartnerUI';
import { COUNTER_PAYMENT_METHODS } from '../../lib/partner';
import { useBooking } from '../../contexts/BookingContext';

interface CounterRow {
  id: string;
  name: string;
  code: string;
  eventIds: string[];
  eventTitles: { id: string; title: string }[];
  location: string;
  description: string;
  status: 'active' | 'inactive';
  paymentMethods: string[];
  permissions: { createBookings: boolean; processPayments: boolean; scanTickets: boolean };
  operatorSubUserIds: string[];
  sales: { bookings: number; tickets: number; revenue: number };
}

interface Draft {
  id?: string;
  name: string;
  code: string;
  eventIds: string[];
  location: string;
  description: string;
  status: 'active' | 'inactive';
  paymentMethods: string[];
  permissions: { createBookings: boolean; processPayments: boolean; scanTickets: boolean };
}

const emptyDraft = (): Draft => ({
  name: '',
  code: '',
  eventIds: [],
  location: '',
  description: '',
  status: 'active',
  paymentMethods: ['cash', 'upi'],
  permissions: { createBookings: true, processPayments: true, scanTickets: false },
});

export const PartnerCounters: React.FC = () => {
  const { showToast } = useBooking();
  const { data, loading, error, reload } = usePartnerApi<{ counters: CounterRow[] }>('/api/partner/counters');
  const eventsApi = usePartnerApi<{ events: any[] }>('/api/partner/events');
  const meApi = usePartnerApi<{ subUsers: any[]; viewer: any }>('/api/partner/me');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState('');

  const isOwner = meApi.data?.viewer?.kind === 'partner';
  const counters = data?.counters || [];
  const events = eventsApi.data?.events || [];
  const subUsers = meApi.data?.subUsers || [];

  const totals = useMemo(
    () =>
      counters.reduce(
        (acc, c) => ({
          revenue: acc.revenue + (c.sales?.revenue || 0),
          tickets: acc.tickets + (c.sales?.tickets || 0),
        }),
        { revenue: 0, tickets: 0 }
      ),
    [counters]
  );

  const save = async () => {
    if (!draft) return;
    setSaving(true);
    const payload = {
      name: draft.name,
      code: draft.code,
      eventIds: draft.eventIds,
      location: draft.location,
      description: draft.description,
      status: draft.status,
      paymentMethods: draft.paymentMethods,
      permissions: draft.permissions,
    };
    const res = draft.id
      ? await partnerRequest(`/api/partner/counters/${draft.id}`, { method: 'PATCH', body: payload })
      : await partnerRequest('/api/partner/counters', { method: 'POST', body: payload });
    setSaving(false);
    if (!res.ok) {
      showToast(res.error || 'Could not save counter.', 'error');
      return;
    }
    showToast(draft.id ? 'Counter updated.' : 'Counter created.', 'success');
    setDraft(null);
    await reload();
  };

  const toggle = async (counter: CounterRow) => {
    setBusyId(counter.id);
    const res = await partnerRequest(`/api/partner/counters/${counter.id}`, {
      method: 'PATCH',
      body: { status: counter.status === 'active' ? 'inactive' : 'active' },
    });
    setBusyId('');
    if (!res.ok) showToast(res.error || 'Could not update counter.', 'error');
    else {
      showToast(counter.status === 'active' ? 'Counter deactivated.' : 'Counter activated.', 'success');
      await reload();
    }
  };

  const remove = async (counter: CounterRow) => {
    if (!window.confirm(`Delete counter "${counter.name}"? It will be deactivated and removed from your team members.`)) return;
    setBusyId(counter.id);
    const res = await partnerRequest(`/api/partner/counters/${counter.id}`, { method: 'DELETE' });
    setBusyId('');
    if (!res.ok) showToast(res.error || 'Could not delete counter.', 'error');
    else {
      showToast('Counter deleted.', 'success');
      await reload();
    }
  };

  if (loading && !data) return <Loading label="Loading counters…" />;
  if (error && !data) return <ErrorState message={error} onRetry={reload} />;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-heading font-extrabold text-2xl text-white">My Ticket Counters</h1>
          <p className="text-[11px] text-gray-500 mt-1">
            Counters are private to your partner account. Other partners can never see or modify them.
          </p>
        </div>
        {isOwner && (
          <PrimaryButton onClick={() => setDraft(emptyDraft())} disabled={events.length === 0}>
            <Plus className="w-3.5 h-3.5" /> New counter
          </PrimaryButton>
        )}
      </div>

      {!isOwner && (
        <div className="rounded-xl border border-white/10 bg-white/[0.02] px-4 py-3 text-[11px] text-gray-400">
          You can view and sell from your assigned counters. Counter creation and settings are managed by your partner owner.
        </div>
      )}

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <StatCard label="Counters" value={counters.length} />
        <StatCard label="Active" value={counters.filter((c) => c.status === 'active').length} tone="green" />
        <StatCard label="Tickets sold" value={totals.tickets} />
        <StatCard label="Counter revenue" value={money(totals.revenue)} tone="gold" />
      </div>

      {counters.length === 0 ? (
        <PartnerCard>
          <EmptyBlock
            title="No counters yet"
            description={
              events.length === 0
                ? 'You need an assigned event before creating a counter.'
                : 'Create your first ticket counter to start selling at the venue.'
            }
            action={isOwner && events.length > 0 ? <PrimaryButton onClick={() => setDraft(emptyDraft())}><Plus className="w-3.5 h-3.5" /> New counter</PrimaryButton> : undefined}
          />
        </PartnerCard>
      ) : (
        <PartnerCard title="All counters" description="Sales per counter include only bookings taken at that counter">
          <DataTable
            rows={counters}
            rowKey={(c) => c.id}
            columns={[
              {
                key: 'name',
                label: 'Counter',
                render: (c) => (
                  <div>
                    <p className="font-semibold text-white text-[11px]">{c.name}</p>
                    <p className="text-[10px] text-gray-500 font-mono">{c.code}</p>
                  </div>
                ),
              },
              { key: 'eventTitles', label: 'Events', render: (c) => c.eventTitles.map((e) => e.title).join(', ') || '—' },
              { key: 'location', label: 'Location', render: (c) => c.location || '—' },
              { key: 'status', label: 'Status', render: (c) => <Badge tone={c.status === 'active' ? 'green' : 'red'}>{c.status}</Badge> },
              { key: 'paymentMethods', label: 'Payments', render: (c) => c.paymentMethods.join(', ') },
              { key: 'operators', label: 'Operators', render: (c) => String(subUsers.filter((s: any) => s.counterIds?.includes(c.id)).length) },
              { key: 'bookings', label: 'Bookings', render: (c) => c.sales?.bookings || 0 },
              { key: 'revenue', label: 'Revenue', render: (c) => money(c.sales?.revenue || 0) },
              ...(isOwner
                ? [
                    {
                      key: 'actions',
                      label: 'Actions',
                      render: (c: CounterRow) => (
                        <div className="flex items-center gap-1.5">
                          <button
                            onClick={() => setDraft({
                              id: c.id,
                              name: c.name,
                              code: c.code,
                              eventIds: c.eventIds,
                              location: c.location,
                              description: c.description,
                              status: c.status,
                              paymentMethods: c.paymentMethods,
                              permissions: c.permissions,
                            })}
                            className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-gray-300"
                            title="Edit counter"
                          >
                            <Edit3 className="w-3.5 h-3.5" />
                          </button>
                          <button
                            onClick={() => toggle(c)}
                            disabled={busyId === c.id}
                            className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-gray-300 disabled:opacity-40"
                            title={c.status === 'active' ? 'Deactivate' : 'Activate'}
                          >
                            <Power className="w-3.5 h-3.5" />
                          </button>
                          <button
                            onClick={() => remove(c)}
                            disabled={busyId === c.id}
                            className="p-1.5 rounded-lg bg-red-500/10 hover:bg-red-500/20 text-red-400 disabled:opacity-40"
                            title="Delete counter"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ),
                    },
                  ]
                : []),
            ]}
          />
        </PartnerCard>
      )}

      {draft && (
        <Modal title={draft.id ? 'Edit counter' : 'New ticket counter'} onClose={() => setDraft(null)} wide>
          <div className="space-y-3">
            <div className="grid sm:grid-cols-2 gap-3">
              <Field label="Counter name">
                <Input value={draft.name} maxLength={80} placeholder="Main Gate Box Office" onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
              </Field>
              <Field label="Counter code" hint="Unique within your account, e.g. MG-01">
                <Input value={draft.code} maxLength={40} placeholder="MG-01" onChange={(e) => setDraft({ ...draft, code: e.target.value.toUpperCase() })} />
              </Field>
            </div>

            <Field label="Assigned events" hint="Only your assigned events can be selected.">
              <div className="grid sm:grid-cols-2 gap-1.5 rounded-lg border border-white/10 bg-[#0D0D0D] p-2.5 max-h-40 overflow-y-auto">
                {events.map((evt) => (
                  <Checkbox
                    key={evt.id}
                    label={evt.title}
                    checked={draft.eventIds.includes(evt.id)}
                    onChange={(checked) =>
                      setDraft({
                        ...draft,
                        eventIds: checked ? [...draft.eventIds, evt.id] : draft.eventIds.filter((id) => id !== evt.id),
                      })
                    }
                  />
                ))}
              </div>
            </Field>

            <div className="grid sm:grid-cols-2 gap-3">
              <Field label="Location">
                <Input value={draft.location} maxLength={200} placeholder="Gate 2, North Stand" onChange={(e) => setDraft({ ...draft, location: e.target.value })} />
              </Field>
              <Field label="Status">
                <Select value={draft.status} onChange={(e) => setDraft({ ...draft, status: e.target.value as 'active' | 'inactive' })}>
                  <option value="active">Active</option>
                  <option value="inactive">Inactive</option>
                </Select>
              </Field>
            </div>

            <Field label="Description">
              <Textarea value={draft.description} maxLength={500} placeholder="Walk-in sales counter near the main entrance" onChange={(e) => setDraft({ ...draft, description: e.target.value })} />
            </Field>

            <Field label="Supported payment methods">
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5 rounded-lg border border-white/10 bg-[#0D0D0D] p-2.5">
                {COUNTER_PAYMENT_METHODS.map((method) => (
                  <Checkbox
                    key={method}
                    label={method.replace('_', ' ')}
                    checked={draft.paymentMethods.includes(method)}
                    onChange={(checked) =>
                      setDraft({
                        ...draft,
                        paymentMethods: checked
                          ? [...draft.paymentMethods, method]
                          : draft.paymentMethods.filter((m) => m !== method),
                      })
                    }
                  />
                ))}
              </div>
            </Field>

            <Field label="Counter permissions">
              <div className="grid sm:grid-cols-3 gap-1.5 rounded-lg border border-white/10 bg-[#0D0D0D] p-2.5">
                <Checkbox label="Create bookings" checked={draft.permissions.createBookings} onChange={(v) => setDraft({ ...draft, permissions: { ...draft.permissions, createBookings: v } })} />
                <Checkbox label="Process payments" checked={draft.permissions.processPayments} onChange={(v) => setDraft({ ...draft, permissions: { ...draft.permissions, processPayments: v } })} />
                <Checkbox label="Scan tickets" checked={draft.permissions.scanTickets} onChange={(v) => setDraft({ ...draft, permissions: { ...draft.permissions, scanTickets: v } })} />
              </div>
            </Field>

            <p className="text-[10px] text-gray-500 flex items-center gap-1.5">
              <Store className="w-3 h-3" /> Assign operators from <strong className="text-gray-300">My Team</strong> after saving the counter.
            </p>

            <div className="flex justify-end gap-2 pt-1">
              <GhostButton onClick={() => setDraft(null)}>Cancel</GhostButton>
              <PrimaryButton onClick={save} loading={saving} disabled={!draft.name || !draft.code || draft.eventIds.length === 0}>
                {draft.id ? 'Save changes' : 'Create counter'}
              </PrimaryButton>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
};

export default PartnerCounters;
