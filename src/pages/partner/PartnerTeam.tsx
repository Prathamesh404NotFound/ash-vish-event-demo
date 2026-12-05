import React, { useMemo, useState } from 'react';
import { sendPasswordResetEmail } from 'firebase/auth';
import { Edit3, KeyRound, Mail, Plus, Power, Trash2, Users } from 'lucide-react';
import { auth } from '../../lib/firebase';
import { useBooking } from '../../contexts/BookingContext';
import {
  Badge, Checkbox, DataTable, EmptyBlock, ErrorState, Field, GhostButton, Input, Loading, Modal, money,
  PartnerCard, PrimaryButton, Select, StatCard, partnerRequest, usePartnerApi,
} from '../../components/partner/PartnerUI';
import { DEFAULT_SUB_USER_PERMISSIONS, SUB_USER_PERMISSION_LABELS, SubUserPermissions } from '../../lib/partner';

interface SubUser {
  id: string;
  name: string;
  email: string;
  phone: string;
  userId: string | null;
  status: 'active' | 'inactive';
  eventIds: string[];
  counterIds: string[];
  permissions: SubUserPermissions;
}

interface Draft {
  id?: string;
  name: string;
  email: string;
  phone: string;
  status: 'active' | 'inactive';
  eventIds: string[];
  counterIds: string[];
  permissions: SubUserPermissions;
}

const emptyDraft = (): Draft => ({
  name: '',
  email: '',
  phone: '',
  status: 'active',
  eventIds: [],
  counterIds: [],
  permissions: { ...DEFAULT_SUB_USER_PERMISSIONS },
});

export const PartnerTeam: React.FC = () => {
  const { showToast } = useBooking();
  const { data, loading, error, reload } = usePartnerApi<{ subUsers: SubUser[] }>('/api/partner/sub-users');
  const meApi = usePartnerApi<{ viewer: any }>('/api/partner/me');
  const eventsApi = usePartnerApi<{ events: any[] }>('/api/partner/events');
  const countersApi = usePartnerApi<{ counters: any[] }>('/api/partner/counters');
  const reportsApi = usePartnerApi<{ report: any }>('/api/partner/reports');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState('');

  const subUsers = data?.subUsers || [];
  const events = eventsApi.data?.events || [];
  const counters = countersApi.data?.counters || [];
  const performance = useMemo(() => {
    const map = new Map<string, any>();
    for (const row of reportsApi.data?.report?.bySubUser || []) map.set(row.key, row);
    return map;
  }, [reportsApi.data]);

  const availableCounters = (eventIds: string[]) =>
    counters.filter((c) => c.status === 'active' && (eventIds.length === 0 || c.eventIds.some((id: string) => eventIds.includes(id))));

  const save = async () => {
    if (!draft) return;
    setSaving(true);
    const body = {
      name: draft.name,
      email: draft.email,
      phone: draft.phone,
      status: draft.status,
      eventIds: draft.eventIds,
      counterIds: draft.counterIds,
      permissions: draft.permissions,
    };
    const res = draft.id
      ? await partnerRequest(`/api/partner/sub-users/${draft.id}`, { method: 'PATCH', body })
      : await partnerRequest('/api/partner/sub-users', { method: 'POST', body });
    setSaving(false);
    if (!res.ok) {
      showToast(res.error || 'Could not save team member.', 'error');
      return;
    }
    showToast(draft.id ? 'Team member updated.' : 'Team member invited.', 'success');
    setDraft(null);
    await reload();
  };

  const toggle = async (sub: SubUser) => {
    setBusyId(sub.id);
    const res = await partnerRequest(`/api/partner/sub-users/${sub.id}`, {
      method: 'PATCH',
      body: { status: sub.status === 'active' ? 'inactive' : 'active' },
    });
    setBusyId('');
    if (!res.ok) showToast(res.error || 'Could not update team member.', 'error');
    else {
      showToast(sub.status === 'active' ? 'Account deactivated.' : 'Account activated.', 'success');
      await reload();
    }
  };

  const remove = async (sub: SubUser) => {
    if (!window.confirm(`Remove ${sub.name} from your team? They will lose access immediately.`)) return;
    setBusyId(sub.id);
    const res = await partnerRequest(`/api/partner/sub-users/${sub.id}`, { method: 'DELETE' });
    setBusyId('');
    if (!res.ok) showToast(res.error || 'Could not remove team member.', 'error');
    else {
      showToast('Team member removed.', 'success');
      await reload();
    }
  };

  const resetPassword = async (sub: SubUser) => {
    if (!sub.email) return;
    try {
      await sendPasswordResetEmail(auth, sub.email);
      showToast(`Password reset email sent to ${sub.email}.`, 'success');
    } catch (err: any) {
      showToast(err?.message || 'Could not send the reset email.', 'error');
    }
  };

  if (loading && !data) return <Loading label="Loading your team…" />;
  if (error && !data) return <ErrorState message={error} onRetry={reload} />;

  if (meApi.data && meApi.data.viewer?.kind !== 'partner') {
    return (
      <div className="space-y-5">
        <h1 className="font-heading font-extrabold text-2xl text-white">My Team</h1>
        <PartnerCard>
          <EmptyBlock
            title="Team management is restricted"
            description="Only the Event Partner owner can invite or manage sub-users. Ask your partner administrator for changes."
          />
        </PartnerCard>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-heading font-extrabold text-2xl text-white">My Team</h1>
          <p className="text-[11px] text-gray-500 mt-1">
            Sub-users only see the events and counters you assign here — never your whole account.
          </p>
        </div>
        <PrimaryButton onClick={() => setDraft(emptyDraft())} disabled={events.length === 0}>
          <Plus className="w-3.5 h-3.5" /> Invite team member
        </PrimaryButton>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <StatCard label="Team members" value={subUsers.length} />
        <StatCard label="Active" value={subUsers.filter((s) => s.status === 'active').length} tone="green" />
        <StatCard label="Linked accounts" value={subUsers.filter((s) => s.userId).length} />
        <StatCard label="Pending invites" value={subUsers.filter((s) => !s.userId).length} tone="gold" />
      </div>

      {subUsers.length === 0 ? (
        <PartnerCard>
          <EmptyBlock
            title="No team members yet"
            description="Invite counter operators by email. If they already have an Ash-vish account the access applies immediately; otherwise it links automatically the first time they sign in with that email."
            action={events.length > 0 ? <PrimaryButton onClick={() => setDraft(emptyDraft())}><Plus className="w-3.5 h-3.5" /> Invite team member</PrimaryButton> : undefined}
          />
        </PartnerCard>
      ) : (
        <PartnerCard title="Team members" description="Counters and events assigned per person">
          <DataTable
            rows={subUsers}
            rowKey={(s) => s.id}
            columns={[
              {
                key: 'name',
                label: 'Member',
                render: (s) => (
                  <div>
                    <p className="font-semibold text-white text-[11px]">{s.name}</p>
                    <p className="text-[10px] text-gray-500">{s.email}</p>
                  </div>
                ),
              },
              { key: 'phone', label: 'Mobile', render: (s) => s.phone || '—' },
              { key: 'status', label: 'Status', render: (s) => <Badge tone={s.status === 'active' ? 'green' : 'red'}>{s.status}</Badge> },
              {
                key: 'counters',
                label: 'Counters',
                render: (s) => counters.filter((c) => s.counterIds.includes(c.id)).map((c) => c.name).join(', ') || '—',
              },
              {
                key: 'events',
                label: 'Events',
                render: (s) => events.filter((e) => s.eventIds.includes(e.id)).map((e) => e.title).join(', ') || '—',
              },
              {
                key: 'sales',
                label: 'Sales',
                render: (s) => {
                  const p = performance.get(s.id);
                  return p ? `${p.bookings} · ${money(p.revenue)}` : '0 · ₹0';
                },
              },
              {
                key: 'actions',
                label: 'Actions',
                render: (s) => (
                  <div className="flex items-center gap-1.5">
                    <button
                      onClick={() => setDraft({
                        id: s.id,
                        name: s.name,
                        email: s.email,
                        phone: s.phone,
                        status: s.status,
                        eventIds: s.eventIds,
                        counterIds: s.counterIds,
                        permissions: s.permissions,
                      })}
                      className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-gray-300"
                      title="Edit member"
                    >
                      <Edit3 className="w-3.5 h-3.5" />
                    </button>
                    <button onClick={() => toggle(s)} disabled={busyId === s.id} className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-gray-300 disabled:opacity-40" title={s.status === 'active' ? 'Deactivate' : 'Activate'}>
                      <Power className="w-3.5 h-3.5" />
                    </button>
                    <button onClick={() => resetPassword(s)} className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-gray-300" title="Send password reset email">
                      <KeyRound className="w-3.5 h-3.5" />
                    </button>
                    <button onClick={() => remove(s)} disabled={busyId === s.id} className="p-1.5 rounded-lg bg-red-500/10 hover:bg-red-500/20 text-red-400 disabled:opacity-40" title="Remove member">
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ),
              },
            ]}
          />
        </PartnerCard>
      )}

      {draft && (
        <Modal title={draft.id ? 'Edit team member' : 'Invite team member'} onClose={() => setDraft(null)} wide>
          <div className="space-y-3">
            <div className="grid sm:grid-cols-2 gap-3">
              <Field label="Full name">
                <Input value={draft.name} maxLength={120} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
              </Field>
              <Field label="Email address" hint="Their sign-in email">
                <Input
                  type="email"
                  value={draft.email}
                  maxLength={200}
                  disabled={Boolean(draft.id)}
                  onChange={(e) => setDraft({ ...draft, email: e.target.value })}
                />
              </Field>
            </div>
            <div className="grid sm:grid-cols-2 gap-3">
              <Field label="Mobile number">
                <Input value={draft.phone} maxLength={30} placeholder="+91 98765 43210" onChange={(e) => setDraft({ ...draft, phone: e.target.value })} />
              </Field>
              <Field label="Account status">
                <Select value={draft.status} onChange={(e) => setDraft({ ...draft, status: e.target.value as 'active' | 'inactive' })}>
                  <option value="active">Active</option>
                  <option value="inactive">Inactive</option>
                </Select>
              </Field>
            </div>

            <Field label="Assigned events" hint="Sub-users never inherit your other events.">
              <div className="grid sm:grid-cols-2 gap-1.5 rounded-lg border border-white/10 bg-[#0D0D0D] p-2.5 max-h-36 overflow-y-auto">
                {events.map((evt) => (
                  <Checkbox
                    key={evt.id}
                    label={evt.title}
                    checked={draft.eventIds.includes(evt.id)}
                    onChange={(checked) => {
                      const eventIds = checked ? [...draft.eventIds, evt.id] : draft.eventIds.filter((id) => id !== evt.id);
                      const validCounters = availableCounters(eventIds).map((c) => c.id);
                      setDraft({
                        ...draft,
                        eventIds,
                        counterIds: draft.counterIds.filter((id) => validCounters.includes(id)),
                      });
                    }}
                  />
                ))}
              </div>
            </Field>

            <Field label="Assigned ticket counters">
              <div className="grid sm:grid-cols-2 gap-1.5 rounded-lg border border-white/10 bg-[#0D0D0D] p-2.5 max-h-36 overflow-y-auto">
                {availableCounters(draft.eventIds).length === 0 ? (
                  <p className="text-[10px] text-gray-500">Create a counter for the selected events first.</p>
                ) : (
                  availableCounters(draft.eventIds).map((counter) => (
                    <Checkbox
                      key={counter.id}
                      label={`${counter.name} (${counter.code})`}
                      checked={draft.counterIds.includes(counter.id)}
                      onChange={(checked) =>
                        setDraft({
                          ...draft,
                          counterIds: checked ? [...draft.counterIds, counter.id] : draft.counterIds.filter((id) => id !== counter.id),
                        })
                      }
                    />
                  ))
                )}
              </div>
            </Field>

            <Field label="Permissions">
              <div className="grid sm:grid-cols-2 gap-1.5 rounded-lg border border-white/10 bg-[#0D0D0D] p-2.5">
                {(Object.keys(SUB_USER_PERMISSION_LABELS) as (keyof SubUserPermissions)[]).map((key) => (
                  <Checkbox
                    key={key}
                    label={SUB_USER_PERMISSION_LABELS[key]}
                    checked={draft.permissions[key]}
                    onChange={(v) => setDraft({ ...draft, permissions: { ...draft.permissions, [key]: v } })}
                  />
                ))}
              </div>
            </Field>

            <p className="text-[10px] text-gray-500 flex items-center gap-1.5">
              <Mail className="w-3 h-3" /> If no Ash-vish account exists for this email yet, access activates the first time they sign in and the account links automatically.
            </p>

            <div className="flex justify-end gap-2 pt-1">
              <GhostButton onClick={() => setDraft(null)}>Cancel</GhostButton>
              <PrimaryButton
                onClick={save}
                loading={saving}
                disabled={!draft.name || !draft.email || draft.eventIds.length === 0}
              >
                {draft.id ? 'Save changes' : 'Send invite'}
              </PrimaryButton>
            </div>
          </div>
        </Modal>
      )}

      <p className="text-[10px] text-gray-500 flex items-center gap-1.5">
        <Users className="w-3 h-3" /> Sub-users cannot create other users or change partner settings.
      </p>
    </div>
  );
};

export default PartnerTeam;
