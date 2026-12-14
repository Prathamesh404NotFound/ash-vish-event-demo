import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { QRCodeCanvas } from 'qrcode.react';

export interface QrSheetTicket {
  ticketNumber: string;
  qrCodeValue: string;
}

export interface QrSheetOptions {
  tickets: QrSheetTicket[];
  eventTitle: string;
  tierName: string;
  batchId: string;
  label?: string;
}

/**
 * Render one QR payload to a PNG data URL without touching the visible page.
 * The canvas is mounted off-screen, painted synchronously, read, then removed.
 */
const renderQrDataUrl = (value: string, size: number): string => {
  const host = document.createElement('div');
  host.setAttribute('data-qr-sheet-host', 'true');
  host.style.position = 'fixed';
  host.style.left = '-10000px';
  host.style.top = '0';
  host.style.width = '0';
  host.style.height = '0';
  host.style.overflow = 'hidden';
  host.style.pointerEvents = 'none';
  document.body.appendChild(host);

  let root: Root | null = null;
  try {
    root = createRoot(host);
    flushSync(() => {
      root!.render(
        createElement(QRCodeCanvas, {
          value,
          size,
          level: 'M',
          bgColor: '#FFFFFF',
          fgColor: '#000000',
          includeMargin: false,
        })
      );
    });
    const canvas = host.querySelector('canvas');
    if (!canvas) throw new Error('QR canvas was not created.');
    return canvas.toDataURL('image/png', 1.0);
  } finally {
    if (root) root.unmount();
    host.remove();
  }
};

const safeName = (text: string) =>
  String(text || '')
    .replace(/[^a-z0-9]+/gi, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40) || 'batch';

/**
 * Build a print sheet (A4 PDF) that holds only QR codes.
 *
 * Every cell shows one scannable QR and its ticket number beneath it. No pass
 * link, no URL and no attendee data is printed. 35 codes fit on one A4 page
 * (5 columns × 7 rows) so a whole batch prints on a few sheets.
 */
export const generateQrSheetPdf = async (options: QrSheetOptions): Promise<number> => {
  const tickets = (options.tickets || []).filter((t) => t && t.qrCodeValue);
  if (tickets.length === 0) {
    throw new Error('This batch has no QR codes to print.');
  }

  const { default: jsPDF } = await import('jspdf');
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });

  const pageWidth = 210;
  const pageHeight = 297;
  const marginX = 12;
  const headerHeight = 16;
  const topY = 9 + headerHeight;
  const columns = 5;
  const rows = 7;
  const perPage = columns * rows;
  const cellWidth = (pageWidth - marginX * 2) / columns;
  const cellHeight = (pageHeight - topY - 8) / rows;
  const qrSize = Math.min(cellWidth - 6, cellHeight - 11);
  const qrPixels = 480;

  const totalPages = Math.ceil(tickets.length / perPage);
  const subtitle = [options.tierName, options.label].filter(Boolean).join(' • ').slice(0, 90);

  for (let index = 0; index < tickets.length; index++) {
    const ticket = tickets[index];
    const slot = index % perPage;
    const col = slot % columns;
    const row = Math.floor(slot / columns);
    const pageIndex = Math.floor(index / perPage);

    if (slot === 0) {
      if (pageIndex > 0) doc.addPage();
      // Plain sheet header: batch context on paper, no links printed.
      doc.setTextColor(0, 0, 0);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(11);
      doc.text('ASH & VISH EVENTS — QR SHEET', marginX, 13);
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8);
      doc.setTextColor(70, 70, 70);
      doc.text(String(options.eventTitle || 'Event').slice(0, 70), marginX, 18);
      if (subtitle) {
        doc.text(subtitle, marginX, 22.5);
      }
      doc.setFontSize(7);
      doc.setTextColor(120, 120, 120);
      doc.text(`Batch ${options.batchId}`, pageWidth - marginX, 13, { align: 'right' });
      doc.text(`Page ${pageIndex + 1} of ${totalPages} • ${perPage} codes per sheet`, pageWidth - marginX, 17.5, { align: 'right' });
      doc.setDrawColor(150, 150, 150);
      doc.setLineWidth(0.2);
      doc.line(marginX, 25, pageWidth - marginX, 25);
    }

    const cellX = marginX + col * cellWidth;
    const cellY = topY + row * cellHeight;

    // Light cut guide: dashed box so the sheet can be cut into single passes.
    doc.setDrawColor(190, 190, 190);
    doc.setLineWidth(0.15);
    doc.setLineDashPattern([1.2, 1.5], 0);
    doc.rect(cellX, cellY, cellWidth, cellHeight);
    doc.setLineDashPattern([], 0);

    const qrX = cellX + (cellWidth - qrSize) / 2;
    const qrY = cellY + 3;
    const dataUrl = renderQrDataUrl(ticket.qrCodeValue, qrPixels);
    doc.addImage(dataUrl, 'PNG', qrX, qrY, qrSize, qrSize, undefined, 'FAST');

    doc.setTextColor(0, 0, 0);
    doc.setFont('courier', 'bold');
    doc.setFontSize(6.5);
    doc.text(ticket.ticketNumber || '—', cellX + cellWidth / 2, qrY + qrSize + 3.6, { align: 'center' });
  }

  const fileName = `QR_Sheet_${safeName(options.eventTitle)}_${safeName(options.tierName)}_${options.batchId}.pdf`;
  doc.save(fileName);
  return tickets.length;
};
