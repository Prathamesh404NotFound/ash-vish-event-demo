import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertCircle, Download, Loader2, RefreshCw } from 'lucide-react';
import { safeFetch } from '../../lib/api';
import { authenticatedApiHeaders } from '../../lib/authHeaders';
import { downloadTable, ExportFormat } from '../../lib/exportFile';

/* ------------------------------- data ------------------------------- */

export interface ApiResult<T = any> {
  ok: boolean;
  status: number;
  data?: T;
  error?: string;
}

export async function partnerRequest<T = any>(
  path: string,
  options?: { method?: string; body?: unknown }
): Promise<ApiResult<T>> {
  try {
    const headers = await authenticatedApiHeaders();
    const res = await safeFetch<T>(path, {
      method: options?.method || 'GET',
      headers,
      ...(options?.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
    return { ok: res.ok, status: res.status, data: res.data, error: res.error };
  } catch (err: any) {
    return { ok: false, status: 0, error: err?.message || 'Network error' };
  }
}

/** Minimal authenticated fetch hook — one request, manual reload. */
export function usePartnerApi<T = any>(path: string | null) {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    if (!path) return;
    setLoading(true);
    setError('');
    const res = await partnerRequest<T>(path);
    if (res.ok && res.data) {
      setData(res.data);
    } else {
      setError(res.error || 'Could not load this section.');
    }
    setLoading(false);
  }, [path]);

  useEffect(() => {
    void load();
  }, [load]);

  return { data, loading, error, reload: load, setData };
}

/* ------------------------------- layout ------------------------------ */

export const PartnerCard: React.FC<{ title?: string; description?: string; actions?: React.ReactNode; children: React.ReactNode; className?: string }> = ({
  title,
  description,
  actions,
  children,
  className = '',
}) => (
  <section className={`rounded-2xl bg-[#121212] border border-white/10 ${className}`}>
    {(title || actions) && (
      <header className="flex flex-wrap items-start justify-between gap-3 px-4 sm:px-5 py-3.5 border-b border-white/10">
        <div className="min-w-0">
          {title && <h2 className="font-heading font-bold text-sm text-white truncate">{title}</h2>}
          {description && <p className="text-[11px] text-gray-500 mt-0.5">{description}</p>}
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </header>
    )}
    <div className="p-4 sm:p-5">{children}</div>
  </section>
);

export const StatCard: React.FC<{ label: string; value: React.ReactNode; hint?: string; tone?: 'gold' | 'green' | 'red' | 'plain' }> = ({
  label,
  value,
  hint,
  tone = 'plain',
}) => {
  const color =
    tone === 'gold' ? 'text-[#D4AF37]' : tone === 'green' ? 'text-emerald-400' : tone === 'red' ? 'text-red-400' : 'text-white';
  return (
    <div className="rounded-2xl bg-[#121212] border border-white/10 p-4">
      <p className="text-[10px] uppercase tracking-wider text-gray-500 font-semibold">{label}</p>
      <p className={`mt-1.5 font-heading font-extrabold text-xl sm:text-2xl ${color} break-words`}>{value}</p>
      {hint && <p className="text-[10px] text-gray-500 mt-1">{hint}</p>}
    </div>
  );
};

export const Badge: React.FC<{ children: React.ReactNode; tone?: 'green' | 'red' | 'gold' | 'gray' }> = ({ children, tone = 'gray' }) => {
  const styles = {
    green: 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20',
    red: 'bg-red-500/10 text-red-400 border-red-500/20',
    gold: 'bg-[#D4AF37]/10 text-[#D4AF37] border-[#D4AF37]/25',
    gray: 'bg-white/5 text-gray-400 border-white/10',
  }[tone];
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded-full border text-[10px] font-semibold uppercase tracking-wide ${styles}`}>
      {children}
    </span>
  );
};

export const Loading: React.FC<{ label?: string }> = ({ label = 'Loading…' }) => (
  <div className="flex items-center justify-center gap-2 py-10 text-gray-400 text-xs">
    <Loader2 className="w-4 h-4 animate-spin text-[#D4AF37]" />
    <span>{label}</span>
  </div>
);

export const ErrorState: React.FC<{ message: string; onRetry?: () => void }> = ({ message, onRetry }) => (
  <div className="flex flex-col items-center justify-center gap-3 py-10 text-center">
    <AlertCircle className="w-7 h-7 text-red-400" />
    <p className="text-xs text-gray-400 max-w-sm">{message}</p>
    {onRetry && (
      <button
        onClick={onRetry}
        className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-[11px] font-semibold text-gray-200"
      >
        <RefreshCw className="w-3.5 h-3.5" /> Retry
      </button>
    )}
  </div>
);

export const EmptyBlock: React.FC<{ title: string; description?: string; action?: React.ReactNode }> = ({ title, description, action }) => (
  <div className="text-center py-10">
    <p className="text-sm font-semibold text-white">{title}</p>
    {description && <p className="text-[11px] text-gray-500 mt-1 max-w-sm mx-auto">{description}</p>}
    {action && <div className="mt-4 flex justify-center">{action}</div>}
  </div>
);

/* ------------------------------- forms ------------------------------- */

export const Field: React.FC<{ label: string; hint?: string; children: React.ReactNode }> = ({ label, hint, children }) => (
  <label className="block">
    <span className="text-[10px] uppercase tracking-wider text-gray-500 font-semibold">{label}</span>
    <div className="mt-1">{children}</div>
    {hint && <span className="block text-[10px] text-gray-500 mt-1">{hint}</span>}
  </label>
);

const fieldClass =
  'w-full rounded-lg bg-[#0D0D0D] border border-white/10 px-3 py-2 text-xs text-white placeholder-gray-600 focus:outline-none focus:border-[#D4AF37]/60';

export const Input: React.FC<React.InputHTMLAttributes<HTMLInputElement>> = ({ className = '', ...props }) => (
  <input {...props} className={`${fieldClass} ${className}`} />
);

export const Textarea: React.FC<React.TextareaHTMLAttributes<HTMLTextAreaElement>> = ({ className = '', ...props }) => (
  <textarea {...props} className={`${fieldClass} min-h-[70px] ${className}`} />
);

export const Select: React.FC<React.SelectHTMLAttributes<HTMLSelectElement>> = ({ className = '', children, ...props }) => (
  <select {...props} className={`${fieldClass} cursor-pointer ${className}`}>
    {children}
  </select>
);

export const Checkbox: React.FC<{ checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }> = ({
  checked,
  onChange,
  label,
  disabled,
}) => (
  <label className={`flex items-center gap-2 text-[11px] ${disabled ? 'text-gray-600' : 'text-gray-300'}`}>
    <input
      type="checkbox"
      checked={checked}
      disabled={disabled}
      onChange={(e) => onChange(e.target.checked)}
      className="w-3.5 h-3.5 accent-[#D4AF37]"
    />
    <span>{label}</span>
  </label>
);

export const PrimaryButton: React.FC<React.ButtonHTMLAttributes<HTMLButtonElement> & { loading?: boolean }> = ({
  children,
  className = '',
  loading,
  disabled,
  ...props
}) => (
  <button
    {...props}
    disabled={disabled || loading}
    className={`inline-flex items-center justify-center gap-2 rounded-lg bg-[#D4AF37] hover:bg-[#E3C456] disabled:opacity-50 disabled:cursor-not-allowed text-black font-bold text-[11px] px-3.5 py-2 transition-colors ${className}`}
  >
    {loading && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
    {children}
  </button>
);

export const GhostButton: React.FC<React.ButtonHTMLAttributes<HTMLButtonElement>> = ({ children, className = '', ...props }) => (
  <button
    {...props}
    className={`inline-flex items-center justify-center gap-2 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-gray-200 font-semibold text-[11px] px-3 py-2 transition-colors ${className}`}
  >
    {children}
  </button>
);

export const Modal: React.FC<{ title: string; onClose: () => void; children: React.ReactNode; wide?: boolean }> = ({
  title,
  onClose,
  children,
  wide,
}) => (
  <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-start sm:items-center justify-center p-3 sm:p-6 overflow-y-auto" onClick={onClose}>
    <div
      className={`w-full ${wide ? 'max-w-3xl' : 'max-w-lg'} rounded-2xl bg-[#121212] border border-white/10 shadow-2xl my-6`}
      onClick={(e) => e.stopPropagation()}
    >
      <header className="flex items-center justify-between px-4 py-3 border-b border-white/10">
        <h3 className="font-heading font-bold text-sm text-white">{title}</h3>
        <button onClick={onClose} className="text-gray-500 hover:text-white text-lg leading-none px-1" aria-label="Close">
          ×
        </button>
      </header>
      <div className="p-4">{children}</div>
    </div>
  </div>
);

/* ------------------------------- tables ------------------------------ */

export interface Column<T> {
  key: string;
  label: string;
  render?: (row: any) => React.ReactNode;
  className?: string;
}

export function DataTable<T extends Record<string, any>>({
  columns,
  rows,
  empty,
  rowKey,
}: {
  columns: Column<T>[];
  rows: T[];
  empty?: React.ReactNode;
  rowKey: (row: any, index: number) => string;
}) {
  if (rows.length === 0) {
    return <>{empty || <EmptyBlock title="Nothing here yet" description="Records will appear here once activity starts." />}</>;
  }
  return (
    <div className="overflow-x-auto -mx-1">
      <table className="w-full min-w-[640px] text-left">
        <thead>
          <tr className="text-[10px] uppercase tracking-wider text-gray-500">
            {columns.map((c) => (
              <th key={c.key} className={`px-2.5 py-2 font-semibold whitespace-nowrap ${c.className || ''}`}>
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={rowKey(row, i)} className="border-t border-white/5 hover:bg-white/[0.02]">
              {columns.map((c) => (
                <td key={c.key} className={`px-2.5 py-2.5 text-[11px] text-gray-300 align-top ${c.className || ''}`}>
                  {c.render ? c.render(row) : (row[c.key] ?? '—')}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** CSV / Excel export button (PDF is not supported by the existing exporter). */
export const ExportButton: React.FC<{
  headers: string[];
  rows: (string | number | null | undefined)[][];
  baseName: string;
  format?: ExportFormat;
  label?: string;
}> = ({ headers, rows, baseName, format = 'csv', label }) => {
  const chosenFormat = (format === 'excel' ? 'excel' : 'csv') as ExportFormat;
  return (
    <GhostButton
      onClick={() => downloadTable(headers, rows, chosenFormat, baseName)}
      title={`Download ${chosenFormat === 'excel' ? 'Excel' : 'CSV'}`}
    >
      <Download className="w-3.5 h-3.5" />
      {label || (chosenFormat === 'excel' ? 'Excel' : 'CSV')}
    </GhostButton>
  );
};

export const money = (value: number) =>
  `₹${(Number(value) || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;

export const formatDateTime = (iso: string) => {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });
};

export const PartnerBackLink: React.FC = () => (
  <Link to="/partner" className="text-[11px] text-[#D4AF37] hover:underline font-semibold">
    ← Back to overview
  </Link>
);
