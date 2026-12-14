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
  /** Called after each code is drawn, so the UI can show progress. */
  onProgress?: (done: number, total: number) => void;
}

/**
 * One off-screen React root is reused for every QR code. Mounting a new root
 * per ticket leaked canvases and blocked the page on large batches (500+).
 */
let qrHost: HTMLDivElement | null = null;
let qrRoot: Root | null = null;

const getQrRoot = (): { host: HTMLDivElement; root: Root } => {
  if (qrHost && qrRoot) return { host: qrHost, root: qrRoot };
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
  qrHost = host;
  qrRoot = createRoot(host);
  return { host, root: qrRoot };
};

const releaseQrRoot = () => {
  try {
    qrRoot?.unmount();
  } catch {
    /* ignore */
  }
  qrHost?.remove();
  qrHost = null;
  qrRoot = null;
};

/** Let the browser paint and handle clicks between QR codes. */
const yieldToBrowser = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const renderQrDataUrl = (host: HTMLDivElement, root: Root, value: string, size: number): string => {
  flushSync(() => {
    root.render(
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
  return canvas.toDataURL('image/png');
};

const safeName = (text: string) =>
  String(text || '')
    .replace(/[^a-z0-9]+/gi, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40) || 'batch';

const triggerDownload = (blob: Blob, filename: string) => {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 4000);
};

/**
 * Build a print sheet (A4 PDF) that holds only QR codes.
 *
 * Every cell shows one scannable QR and its ticket number beneath it. No pass
 * link, no URL and no attendee data is printed. 35 codes fit on one A4 page
 * (5 columns × 7 rows) so a whole batch prints on a few sheets.
 *
 * Each code is drawn between browser paints. That keeps a 1000-code batch from
 * freezing the page and stops the "out of memory" failure seen at 500 codes.
 */
export const generateQrSheetPdf = async (options: QrSheetOptions): Promise<number> => {
  const tickets = (options.tickets || []).filter((t) => t && t.qrCodeValue);
  if (tickets.length === 0) {
    throw new Error('This batch has no QR codes to print.');
  }

  const { default: jsPDF } = await import('jspdf');
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4', compress: true });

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
  const qrPixels = 384;

  const totalPages = Math.ceil(tickets.length / perPage);
  const subtitle = [options.tierName, options.label].filter(Boolean).join(' • ').slice(0, 90);

  const { host, root } = getQrRoot();
  try {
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
        doc.text(`Page ${pageIndex + 1} of ${totalPages} • ${perPage} codes per sheet`, pageWidth - marginX, 17.5, {
          align: 'right',
        });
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
      let dataUrl = '';
      try {
        dataUrl = renderQrDataUrl(host, root, ticket.qrCodeValue, qrPixels);
      } catch {
        // One bad value must not lose the whole sheet.
        dataUrl = '';
      }
      if (dataUrl) {
        doc.addImage(dataUrl, 'PNG', qrX, qrY, qrSize, qrSize, undefined, 'FAST');
      } else {
        doc.setDrawColor(180, 0, 0);
        doc.rect(qrX, qrY, qrSize, qrSize);
        doc.setFontSize(6);
        doc.setTextColor(180, 0, 0);
        doc.text('QR failed', qrX + qrSize / 2, qrY + qrSize / 2, { align: 'center' });
      }

      doc.setTextColor(0, 0, 0);
      doc.setFont('courier', 'bold');
      doc.setFontSize(6.5);
      doc.text(ticket.ticketNumber || '—', cellX + cellWidth / 2, qrY + qrSize + 3.6, { align: 'center' });

      options.onProgress?.(index + 1, tickets.length);
      // Give the page a turn so big batches never lock the browser.
      if ((index + 1) % 10 === 0) await yieldToBrowser();
    }

    const fileName = `QR_Sheet_${safeName(options.eventTitle)}_${safeName(options.tierName)}_${options.batchId}.pdf`;
    triggerDownload(doc.output('blob'), fileName);
    return tickets.length;
  } finally {
    releaseQrRoot();
  }
};
