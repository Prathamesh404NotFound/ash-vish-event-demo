import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { KeyRound, ShieldCheck } from 'lucide-react';
import { useBooking } from '../../contexts/BookingContext';
import {
  Badge, ErrorState, Field, GhostButton, Input, Loading, PartnerCard, PrimaryButton, StatCard,
  partnerRequest, usePartnerApi,
} from '../../components/partner/PartnerUI';

export const PartnerProfile: React.FC = () => {
  const { showToast } = useBooking();
  const { data, loading, error, reload } = usePartnerApi<any>('/api/partner/me');
  const [form, setForm] = useState({ name: '', phone: '', organizationName: '' });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (data?.partner) {
      setForm({
        name: data.partner.name || '',
        phone: data.partner.phone || '',
        organizationName: data.partner.organizationName || '',
      });
    }
  }, [data]);

  if (loading && !data) return <Loading label="Loading profile…" />;
  if (error && !data) return <ErrorState message={error} onRetry={reload} />;

  const partner = data.partner;
  const viewer = data.viewer;
  const isOwner = viewer.kind === 'partner';
  const permissions = partner.permissions || {};

  const save = async () => {
    setSaving(true);
    const res = await partnerRequest('/api/partner/profile', { method: 'PATCH', body: form });
    setSaving(false);
    if (!res.ok) showToast(res.error || 'Could not save profile.', 'error');
    else {
      showToast('Profile updated.', 'success');
      await reload();
    }
  };

  return (
    <div className="space-y-5 max-w-4xl">
      <div>
        <h1 className="font-heading font-extrabold text-2xl text-white">Profile & Settings</h1>
        <p className="text-[11px] text-gray-500 mt-1">
          {isOwner
            ? 'Update your partner contact details. Event assignments and account status are controlled by the platform administrator.'
            : 'Your operator profile. Ask your partner owner to change event or counter assignments.'}
        </p>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <StatCard label="Assigned events" value={data.events?.length || 0} />
        <StatCard label="Counters" value={data.counters?.length || 0} />
        <StatCard label="Bookings" value={data.report?.totalBookings || 0} />
        <StatCard label="Revenue" value={`₹${(data.report?.totalRevenue || 0).toLocaleString('en-IN')}`} tone="gold" />
      </div>

      <PartnerCard title="Account" description="Identity and access state">
        <div className="grid sm:grid-cols-2 gap-3 text-[11px]">
          <div>
            <p className="text-[10px] uppercase tracking-wider text-gray-500 font-semibold">Sign-in email</p>
            <p className="mt-1 text-white">{viewer.email || partner.email}</p>
          </div>
          <div>
            <p className="text-[10px] uppercase tracking-wider text-gray-500 font-semibold">Account status</p>
            <p className="mt-1 flex items-center gap-2">
              <Badge tone={partner.status === 'active' ? 'green' : 'red'}>{partner.status}</Badge>
              <Badge tone={isOwner ? 'gold' : 'gray'}>{isOwner ? 'Partner owner' : 'Sub-user'}</Badge>
            </p>
          </div>
          <div>
            <p className="text-[10px] uppercase tracking-wider text-gray-500 font-semibold">Partner name</p>
            <p className="mt-1 text-white">{partner.name}</p>
          </div>
          <div>
            <p className="text-[10px] uppercase tracking-wider text-gray-500 font-semibold">Organization</p>
            <p className="mt-1 text-white">{partner.organizationName || '—'}</p>
          </div>
        </div>
      </PartnerCard>

      {isOwner && (
        <PartnerCard title="Contact details">
          <div className="grid sm:grid-cols-2 gap-3">
            <Field label="Partner name">
              <Input value={form.name} maxLength={120} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </Field>
            <Field label="Organization name">
              <Input value={form.organizationName} maxLength={160} onChange={(e) => setForm({ ...form, organizationName: e.target.value })} />
            </Field>
            <Field label="Contact phone">
              <Input value={form.phone} maxLength={30} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
            </Field>
          </div>
          <div className="mt-3 flex justify-end">
            <PrimaryButton onClick={save} loading={saving} disabled={form.name.trim().length < 2}>
              Save changes
            </PrimaryButton>
          </div>
        </PartnerCard>
      )}

      <PartnerCard title="Partner-level permissions" description="Granted by the platform administrator">
        <ul className="grid sm:grid-cols-3 gap-2 text-[11px] text-gray-300">
          <li className="rounded-lg border border-white/10 bg-[#0D0D0D] px-3 py-2">
            <ShieldCheck className="w-3.5 h-3.5 text-[#D4AF37] mb-1" />
            Price adjustments: <strong>{permissions.canAdjustPricing ? 'Allowed' : 'Not allowed'}</strong>
          </li>
          <li className="rounded-lg border border-white/10 bg-[#0D0D0D] px-3 py-2">
            <ShieldCheck className="w-3.5 h-3.5 text-[#D4AF37] mb-1" />
            Refunds: <strong>{permissions.canRefund ? 'Allowed' : 'Not allowed'}</strong>
          </li>
          <li className="rounded-lg border border-white/10 bg-[#0D0D0D] px-3 py-2">
            <ShieldCheck className="w-3.5 h-3.5 text-[#D4AF37] mb-1" />
            Ticket scanning: <strong>{permissions.canScanTickets ? 'Allowed' : 'Not allowed'}</strong>
          </li>
        </ul>
        <p className="text-[10px] text-gray-500 mt-3">
          Refunds and payment corrections always require a Super Admin, regardless of these flags.
        </p>
      </PartnerCard>

      <PartnerCard title="Security">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="text-[11px] text-gray-400 flex items-start gap-2">
            <KeyRound className="w-4 h-4 text-[#D4AF37] mt-0.5" />
            <span>
              Passwords are managed by Firebase Authentication. Use the reset flow on the sign-in page to change yours;
              partner owners can trigger a reset email for any team member.
            </span>
          </div>
          <Link to="/login">
            <GhostButton>Open sign-in</GhostButton>
          </Link>
        </div>
      </PartnerCard>
    </div>
  );
};

export default PartnerProfile;
