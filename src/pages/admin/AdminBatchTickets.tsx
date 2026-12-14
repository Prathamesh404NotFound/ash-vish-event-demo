import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Layers, Download, Trash2, Ticket as TicketIcon, AlertTriangle, RefreshCw, QrCode } from 'lucide-react';
import { useBooking } from '../../contexts/BookingContext';
import { safeFetch } from '../../lib/api';
import { authenticatedApiHeaders } from '../../lib/authHeaders';
import { downloadTable, type ExportFormat } from '../../lib/exportFile';
import { generateQrSheetPdf } from '../../utils/qrSheet';

interface BatchTicketRow {
  id: string;
  ticketNumber: string;
  tierId: string;
  tierName: string;
  eventId: string;
  eventTitle: string;
  price: number;
  passUrl: string;
  qrCodeValue: string;
  status: string;
  createdAt: string;
}

interface TicketBatch {
  batchId: string;
  label: string;
  eventId: string;
  eventTitle: string;
  tierId: string;
  tierName: string;
  unitPrice: number;
  quantity: number;
  tickets: BatchTicketRow[];
  createdByEmail?: string;
  createdAt: string;
  status: 'active' | 'deleted' | string;
  deletedAt?: string;
  deletedByEmail?: string;
}

const MAX_BATCH_QUANTITY = 1000;

export const AdminBatchTickets: React.FC = () => {
  const { events, showToast } = useBooking();

  const [eventId, setEventId] = useState('');
  const [tierId, setTierId] = useState('');
  const [quantity, setQuantity] = useState('100');
  const [label, setLabel] = useState('');

  const [generating, setGenerating] = useState(false);
  const [loadingBatches, setLoadingBatches] = useState(true);
  const [batches, setBatches] = useState<TicketBatch[]>([]);
  const [lastBatch, setLastBatch] = useState<TicketBatch | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [sheetBatchId, setSheetBatchId] = useState<string | null>(null);
  const [sheetProgress, setSheetProgress] = useState<string>('');

  const selectedEvent = useMemo(() => events.find((e) => e.id === eventId) || null, [events, eventId]);
  const tiers = selectedEvent?.ticketTiers || [];
  const selectedTier = useMemo(() => tiers.find((t) => t.id === tierId) || null, [tiers, tierId]);

  const loadBatches = useCallback(async () => {
    setLoadingBatches(true);
    try {
      const headers = await authenticatedApiHeaders();
      const res = await safeFetch<{ success: boolean; batches?: TicketBatch[]; error?: string }>(
        '/api/admin/tickets/batches',
        { headers }
      );
      if (res.ok && res.data?.success) {
        setBatches(res.data.batches || []);
      } else if (res.data?.error) {
        showToast(res.data.error, 'error');
      }
    } catch {
      showToast('Could not load ticket batches.', 'error');
    } finally {
      setLoadingBatches(false);
    }
  }, [showToast]);

  useEffect(() => {
    void loadBatches();
  }, [loadBatches]);

  // A tier belongs to one event: reset when the event changes.
  useEffect(() => {
    setTierId('');
  }, [eventId]);

  const handleGenerate = async () => {
    if (!selectedEvent) {
      showToast('Select an event first.', 'error');
      return;
    }
    if (!selectedTier) {
      showToast('Select a ticket tier first.', 'error');
      return;
    }
    const qty = Number(quantity);
    if (!Number.isInteger(qty) || qty < 1 || qty > MAX_BATCH_QUANTITY) {
      showToast(`Enter a whole number between 1 and ${MAX_BATCH_QUANTITY}.`, 'error');
      return;
    }
    const remaining = Number(selectedTier.remainingInventory ?? selectedTier.totalInventory ?? 0);
    if (qty > remaining) {
      showToast(`Only ${remaining} ticket(s) remain in ${selectedTier.name}.`, 'error');
      return;
    }
    const confirmed = window.confirm(
      `Generate ${qty} × ${selectedTier.name} ticket(s) for "${selectedEvent.title}"?\n\n` +
        `• ${qty} tickets will be removed from this tier's inventory.\n` +
        `• No attendee details are collected and no WhatsApp/email is sent.\n` +
        `• Download the QR sheet afterwards — those passes are live and scannable.`
    );
    if (!confirmed) return;

    setGenerating(true);
    try {
      const headers = await authenticatedApiHeaders();
      const res = await safeFetch<{ success: boolean; batch?: TicketBatch; error?: string }>(
        '/api/admin/tickets/batches',
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ eventId: selectedEvent.id, tierId: selectedTier.id, quantity: qty, label }),
        }
      );
      if (res.ok && res.data?.success && res.data.batch) {
        setLastBatch(res.data.batch);
        setLabel('');
        showToast(`Generated ${qty} ticket(s). Download the QR sheet to print them.`, 'success');
        void loadBatches();
      } else {
        showToast(res.data?.error || 'Could not generate the ticket batch.', 'error');
      }
    } catch (err: any) {
      showToast(err?.message || 'Could not generate the ticket batch.', 'error');
    } finally {
      setGenerating(false);
    }
  };

  const handleQrSheet = async (batch: TicketBatch) => {
    const tickets = batch.tickets || [];
    if (tickets.length === 0) {
      showToast('This batch has no QR codes to print.', 'error');
      return;
    }
    setSheetBatchId(batch.batchId);
    setSheetProgress(`0 / ${tickets.length}`);
    try {
      const count = await generateQrSheetPdf({
        tickets: tickets.map((t) => ({ ticketNumber: t.ticketNumber, qrCodeValue: t.qrCodeValue })),
        eventTitle: batch.eventTitle,
        tierName: batch.tierName,
        batchId: batch.batchId,
        label: batch.label,
        onProgress: (done, total) => setSheetProgress(`${done} / ${total}`),
      });
      showToast(`QR sheet ready: ${count} code(s) in one PDF.`, 'success');
    } catch (err: any) {
      showToast(err?.message || 'Could not build the QR sheet.', 'error');
    } finally {
      setSheetBatchId(null);
      setSheetProgress('');
    }
  };

  const handleExport = (batch: TicketBatch, format: ExportFormat) => {
    const rows = (batch.tickets || []).map((t) => [
      batch.batchId,
      batch.label,
      t.id,
      t.ticketNumber,
      t.eventTitle,
      t.tierName,
      t.price,
      1,
      t.passUrl,
      t.qrCodeValue,
      t.status,
      t.createdAt,
    ]);
    if (rows.length === 0) {
      showToast('This batch has no tickets to export.', 'error');
      return;
    }
    downloadTable(
      [
        'Batch ID',
        'Batch Label',
        'Ticket ID',
        'Ticket Number',
        'Event',
        'Tier',
        'Unit Price',
        'Tickets',
        'Pass Link',
        'QR Code',
        'Status',
        'Created At',
      ],
      rows,
      format,
      `tickets_${batch.eventTitle.replace(/[^a-z0-9]+/gi, '_').slice(0, 40)}_${batch.tierName.replace(/[^a-z0-9]+/gi, '_').slice(0, 20)}_${batch.batchId}`
    );
    showToast(`Exported ${rows.length} ticket(s) as ${format === 'excel' ? 'Excel' : 'CSV'}.`, 'success');
  };

  const handleDeleteBatch = async (batch: TicketBatch) => {
    const confirmed = window.confirm(
      `Delete all ${batch.quantity} ticket(s) in "${batch.label}"?\n\n` +
        `• The passes stop working immediately.\n` +
        `• ${batch.quantity} ticket(s) return to inventory.\n` +
        `• Batches containing already-scanned tickets cannot be deleted.`
    );
    if (!confirmed) return;

    setDeletingId(batch.batchId);
    try {
      const headers = await authenticatedApiHeaders();
      const res = await safeFetch<{ success: boolean; deleted?: number; alreadyDeleted?: boolean; error?: string }>(
        `/api/admin/tickets/batches/${encodeURIComponent(batch.batchId)}`,
        { method: 'DELETE', headers }
      );
      if (res.ok && res.data?.success) {
        const count = res.data.alreadyDeleted ? 0 : res.data.deleted ?? batch.quantity;
        showToast(`Deleted ${count} ticket(s) and returned them to inventory.`, 'success');
        if (lastBatch?.batchId === batch.batchId) setLastBatch(null);
        void loadBatches();
      } else {
        showToast(res.data?.error || 'Could not delete this batch.', 'error');
      }
    } catch (err: any) {
      showToast(err?.message || 'Could not delete this batch.', 'error');
    } finally {
      setDeletingId(null);
    }
  };

  const visibleBatches = eventId ? batches.filter((b) => b.eventId === eventId) : batches;

  return (
    <div className="space-y-6 max-w-6xl mx-auto">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-2xl bg-[#D4AF37]/10 border border-[#D4AF37]/30 flex items-center justify-center text-[#D4AF37]">
            <Layers className="w-5 h-5" />
          </div>
          <div>
            <h1 className="font-heading font-extrabold text-xl text-white">Batch Ticket Generator</h1>
            <p className="text-xs text-gray-500">
              Issue a block of unassigned passes in one go, then download a QR sheet PDF (codes only, no links).
            </p>
          </div>
        </div>
        <button
          onClick={() => void loadBatches()}
          disabled={loadingBatches}
          className="px-3 py-2 rounded-xl bg-[#141414] border border-white/10 text-xs font-semibold text-gray-300 hover:text-white flex items-center gap-2 disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loadingBatches ? 'animate-spin' : ''}`} />
          <span>Refresh</span>
        </button>
      </div>

      {/* Generator */}
      <div className="bg-[#141414] border border-white/10 rounded-3xl p-5 sm:p-6 space-y-5">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <label className="space-y-1.5">
            <span className="text-[10px] font-bold uppercase tracking-wider text-gray-400">Event</span>
            <select
              value={eventId}
              onChange={(e) => setEventId(e.target.value)}
              className="w-full bg-[#1C1C1C] border border-white/10 rounded-xl px-3 py-2.5 text-xs text-white focus:outline-none focus:border-[#D4AF37]"
            >
              <option value="">Select an event…</option>
              {events.map((evt) => (
                <option key={evt.id} value={evt.id}>
                  {evt.title} — {evt.date}
                </option>
              ))}
            </select>
          </label>

          <label className="space-y-1.5">
            <span className="text-[10px] font-bold uppercase tracking-wider text-gray-400">Ticket Tier</span>
            <select
              value={tierId}
              onChange={(e) => setTierId(e.target.value)}
              disabled={!selectedEvent}
              className="w-full bg-[#1C1C1C] border border-white/10 rounded-xl px-3 py-2.5 text-xs text-white focus:outline-none focus:border-[#D4AF37] disabled:opacity-50"
            >
              <option value="">{selectedEvent ? 'Select a tier…' : 'Select an event first'}</option>
              {tiers.map((tier: any) => (
                <option key={tier.id} value={tier.id}>
                  {tier.name} — ₹{tier.price} ({tier.remainingInventory ?? tier.totalInventory ?? 0} left)
                </option>
              ))}
            </select>
          </label>

          <label className="space-y-1.5">
            <span className="text-[10px] font-bold uppercase tracking-wider text-gray-400">Quantity</span>
            <input
              type="number"
              min={1}
              max={MAX_BATCH_QUANTITY}
              step={1}
              value={quantity}
              onChange={(e) => setQuantity(e.target.value)}
              className="w-full bg-[#1C1C1C] border border-white/10 rounded-xl px-3 py-2.5 text-xs text-white focus:outline-none focus:border-[#D4AF37]"
            />
          </label>

          <label className="space-y-1.5">
            <span className="text-[10px] font-bold uppercase tracking-wider text-gray-400">Batch Label (optional)</span>
            <input
              type="text"
              value={label}
              maxLength={80}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="e.g. VIP printed stock — Diwali"
              className="w-full bg-[#1C1C1C] border border-white/10 rounded-xl px-3 py-2.5 text-xs text-white placeholder:text-gray-600 focus:outline-none focus:border-[#D4AF37]"
            />
          </label>
        </div>

        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-t border-white/5 pt-4">
          <div className="flex items-start gap-2 text-[11px] text-gray-400">
            <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
            <p>
              No attendee name, phone or email is required, and nothing is sent to WhatsApp or email.
              Tickets are live and scannable as soon as they are generated.
            </p>
          </div>
          <button
            onClick={handleGenerate}
            disabled={generating || !selectedEvent || !selectedTier}
            className="px-5 py-2.5 rounded-xl bg-[#D4AF37] text-black font-bold text-xs flex items-center justify-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed shrink-0"
          >
            <TicketIcon className="w-4 h-4" />
            <span>{generating ? 'Generating…' : 'Generate Tickets'}</span>
          </button>
        </div>
      </div>

      {/* Newest batch */}
      {lastBatch && (
        <div className="bg-[#141414] border border-[#D4AF37]/30 rounded-3xl p-5 sm:p-6 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <span className="text-[10px] font-bold uppercase tracking-wider text-[#D4AF37]">Batch ready</span>
              <h2 className="font-heading font-bold text-lg text-white">{lastBatch.label}</h2>
              <p className="text-xs text-gray-400">
                {lastBatch.quantity} × {lastBatch.tierName} • {lastBatch.eventTitle} • Batch ID{' '}
                <span className="font-mono text-gray-300">{lastBatch.batchId}</span>
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                onClick={() => void handleQrSheet(lastBatch)}
                disabled={sheetBatchId === lastBatch.batchId}
                className="px-3 py-2 rounded-xl bg-[#D4AF37] text-black text-xs font-bold flex items-center gap-2 disabled:opacity-60"
              >
                <QrCode className="w-3.5 h-3.5" />
                <span>
                  {sheetBatchId === lastBatch.batchId
                    ? `Building sheet… ${sheetProgress}`
                    : 'QR Sheet (PDF)'}
                </span>
              </button>
              <button
                onClick={() => handleExport(lastBatch, 'csv')}
                className="px-3 py-2 rounded-xl bg-[#1C1C1C] border border-white/10 text-xs font-semibold text-white flex items-center gap-2"
              >
                <Download className="w-3.5 h-3.5" />
                <span>CSV</span>
              </button>
              <button
                onClick={() => handleExport(lastBatch, 'excel')}
                className="px-3 py-2 rounded-xl bg-[#1C1C1C] border border-white/10 text-xs font-semibold text-white flex items-center gap-2"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Excel</span>
              </button>
              <button
                onClick={() => void handleDeleteBatch(lastBatch)}
                disabled={deletingId === lastBatch.batchId}
                className="px-3 py-2 rounded-xl bg-red-500/10 border border-red-500/30 text-xs font-semibold text-red-400 flex items-center gap-2 disabled:opacity-50"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>{deletingId === lastBatch.batchId ? 'Deleting…' : 'Delete batch'}</span>
              </button>
            </div>
          </div>

          <div className="overflow-x-auto rounded-2xl border border-white/10">
            <table className="w-full text-left text-xs text-gray-300">
              <thead className="bg-[#1C1C1C] text-gray-400 uppercase font-bold text-[10px]">
                <tr>
                  <th className="p-3">#</th>
                  <th className="p-3">Ticket Number</th>
                  <th className="p-3">Tier</th>
                  <th className="p-3">Ticket</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {(lastBatch.tickets || []).slice(0, 100).map((t, idx) => (
                  <tr key={t.id} className="hover:bg-white/5">
                    <td className="p-3 text-gray-500">{idx + 1}</td>
                    <td className="p-3 font-mono text-[#D4AF37] font-bold">{t.ticketNumber}</td>
                    <td className="p-3">{t.tierName}</td>
                    <td className="p-3 font-mono text-[#D4AF37] break-all">{t.id}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {(lastBatch.tickets || []).length > 100 && (
              <p className="px-3 py-2 text-[11px] text-gray-500 bg-[#1A1A1A]">
                Showing the first 100 of {lastBatch.tickets.length}. Export the batch for the full list.
              </p>
            )}
          </div>
        </div>
      )}

      {/* Batch history */}
      <div className="space-y-3">
        <h2 className="font-heading font-bold text-lg text-white">Generated Batches</h2>
        <div className="bg-[#141414] border border-white/10 rounded-3xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs text-gray-300">
              <thead className="bg-[#1C1C1C] text-gray-400 uppercase font-bold text-[10px]">
                <tr>
                  <th className="p-3">Batch</th>
                  <th className="p-3">Event</th>
                  <th className="p-3">Tier</th>
                  <th className="p-3">Qty</th>
                  <th className="p-3">Created</th>
                  <th className="p-3">Status</th>
                  <th className="p-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {loadingBatches && (
                  <tr>
                    <td colSpan={7} className="p-6 text-center text-gray-500">
                      Loading batches…
                    </td>
                  </tr>
                )}
                {!loadingBatches && visibleBatches.length === 0 && (
                  <tr>
                    <td colSpan={7} className="p-6 text-center text-gray-500">
                      No batches generated yet.
                    </td>
                  </tr>
                )}
                {!loadingBatches &&
                  visibleBatches.map((batch) => (
                    <tr key={batch.batchId} className="hover:bg-white/5">
                      <td className="p-3">
                        <span className="font-semibold text-white block">{batch.label}</span>
                        <span className="text-[10px] text-gray-500 font-mono">{batch.batchId}</span>
                      </td>
                      <td className="p-3">{batch.eventTitle}</td>
                      <td className="p-3">{batch.tierName}</td>
                      <td className="p-3 font-bold text-white">{batch.quantity}</td>
                      <td className="p-3 text-gray-400">
                        {batch.createdAt ? new Date(batch.createdAt).toLocaleString() : '—'}
                        {batch.createdByEmail ? (
                          <span className="block text-[10px] text-gray-500">{batch.createdByEmail}</span>
                        ) : null}
                      </td>
                      <td className="p-3">
                        <span
                          className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                            batch.status === 'deleted'
                              ? 'bg-red-500/10 text-red-400'
                              : 'bg-emerald-500/10 text-emerald-400'
                          }`}
                        >
                          {batch.status}
                        </span>
                      </td>
                      <td className="p-3">
                        <div className="flex items-center justify-end gap-1.5">
                          <button
                            onClick={() => void handleQrSheet(batch)}
                            disabled={batch.status === 'deleted' || sheetBatchId === batch.batchId}
                            title="Download QR sheet PDF"
                            className="px-2.5 py-1.5 rounded-lg bg-[#D4AF37] text-black text-[10px] font-bold disabled:opacity-40"
                          >
                            {sheetBatchId === batch.batchId ? '…' : 'QR'}
                          </button>
                          <button
                            onClick={() => handleExport(batch, 'csv')}
                            disabled={batch.status === 'deleted'}
                            title="Export CSV"
                            className="px-2.5 py-1.5 rounded-lg bg-white/5 text-gray-300 hover:text-white text-[10px] font-bold disabled:opacity-40"
                          >
                            CSV
                          </button>
                          <button
                            onClick={() => handleExport(batch, 'excel')}
                            disabled={batch.status === 'deleted'}
                            title="Export Excel"
                            className="px-2.5 py-1.5 rounded-lg bg-white/5 text-gray-300 hover:text-white text-[10px] font-bold disabled:opacity-40"
                          >
                            XLS
                          </button>
                          <button
                            onClick={() => void handleDeleteBatch(batch)}
                            disabled={batch.status === 'deleted' || deletingId === batch.batchId}
                            title="Delete this batch"
                            className="p-1.5 rounded-lg bg-red-500/10 text-red-400 hover:bg-red-500/20 disabled:opacity-40"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
};
