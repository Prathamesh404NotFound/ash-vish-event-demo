import React from 'react';
import { Activity as ActivityIcon } from 'lucide-react';
import {
  Badge, DataTable, EmptyBlock, ErrorState, Loading, PartnerCard, formatDateTime, usePartnerApi,
} from '../../components/partner/PartnerUI';

const ACTION_LABELS: Record<string, string> = {
  'partner.created': 'Partner account created',
  'partner.updated': 'Partner details updated',
  'partner.suspended': 'Partner suspended',
  'partner.activated': 'Partner re-activated',
  'partner.deleted': 'Partner archived (access revoked)',
  'partner.events_assigned': 'Events assigned',
  'partner.events_revoked': 'Event access revoked',
  'partner.profile_updated': 'Profile updated',
  'counter.created': 'Counter created',
  'counter.updated': 'Counter updated',
  'counter.activated': 'Counter activated',
  'counter.deactivated': 'Counter deactivated',
  'counter.deleted': 'Counter deleted',
  'sub_user.created': 'Team member invited',
  'sub_user.updated': 'Team member updated',
  'sub_user.permissions_changed': 'Permissions changed',
  'sub_user.status_changed': 'Account status changed',
  'sub_user.deleted': 'Team member removed',
  'booking.created': 'Booking created',
};

export const PartnerActivity: React.FC = () => {
  const { data, loading, error, reload } = usePartnerApi<{ activity: any[] }>('/api/partner/activity');
  const entries = data?.activity || [];

  return (
    <div className="space-y-5">
      <div>
        <h1 className="font-heading font-extrabold text-2xl text-white">Activity Logs</h1>
        <p className="text-[11px] text-gray-500 mt-1">
          Immutable audit trail for your partner account: assignments, counters, team changes and bookings.
        </p>
      </div>

      <PartnerCard title="Recent activity" description={`${entries.length} record${entries.length === 1 ? '' : 's'}`}>
        {loading && !data ? (
          <Loading />
        ) : error ? (
          <ErrorState message={error} onRetry={reload} />
        ) : (
          <DataTable
            rows={entries}
            rowKey={(e: any) => e.id || `${e.action}-${e.timestamp}`}
            empty={<EmptyBlock title="No activity yet" description="Actions on your account will be recorded here." />}
            columns={[
              {
                key: 'action',
                label: 'Action',
                render: (e: any) => (
                  <div className="flex items-center gap-2">
                    <ActivityIcon className="w-3.5 h-3.5 text-[#D4AF37] shrink-0" />
                    <span className="text-white font-semibold">{ACTION_LABELS[e.action] || e.action}</span>
                  </div>
                ),
              },
              { key: 'actorRole', label: 'Actor', render: (e: any) => <Badge tone={e.actorRole === 'super_admin' ? 'gold' : 'gray'}>{e.actorRole}</Badge> },
              { key: 'entityType', label: 'Entity', render: (e: any) => e.entityType || '—' },
              { key: 'entityId', label: 'Reference', render: (e: any) => <span className="font-mono text-[9px] text-gray-500">{e.entityId || '—'}</span> },
              { key: 'timestamp', label: 'When', render: (e: any) => formatDateTime(e.timestamp) },
              {
                key: 'metadata',
                label: 'Details',
                render: (e: any) =>
                  e.metadata ? (
                    <span className="text-[9px] text-gray-500 break-all">
                      {Object.entries(e.metadata)
                        .filter(([, v]) => v !== null && v !== undefined)
                        .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : String(v)}`)
                        .join(' · ')}
                    </span>
                  ) : (
                    '—'
                  ),
              },
            ]}
          />
        )}
      </PartnerCard>
    </div>
  );
};

export default PartnerActivity;
