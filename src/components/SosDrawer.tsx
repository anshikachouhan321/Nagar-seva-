import React, { useEffect, useState } from 'react';
import { PhoneCall, Share2, ShieldAlert, X } from 'lucide-react';
import { apiFetch } from '../lib/api';
import { useI18n } from '../i18n';

interface Helpline {
  id: string;
  name: string;
  number: string;
  category: string;
  city: string;
  verified_source: string;
  last_verified_at: string;
}

const OFFLINE_FALLBACK_HELPLINES: Helpline[] = [
  { id: '1', name: 'National Emergency (ERSS)', number: '112', category: 'emergency', city: 'All India', verified_source: 'MHA India', last_verified_at: '2026-11-01' },
  { id: '2', name: 'Police Control Room', number: '100', category: 'police', city: 'All India', verified_source: 'MHA India', last_verified_at: '2026-11-01' },
  { id: '3', name: 'Fire Brigade', number: '101', category: 'fire', city: 'All India', verified_source: 'State Fire', last_verified_at: '2026-11-01' },
  { id: '4', name: 'Medical Ambulance', number: '108', category: 'medical', city: 'All India', verified_source: 'MoHFW', last_verified_at: '2026-11-01' },
  { id: '5', name: 'Women Helpline', number: '1091', category: 'women', city: 'All India', verified_source: 'NCW India', last_verified_at: '2026-11-01' },
  { id: '6', name: 'Water Tanker & Pipe Leak', number: '1916', category: 'water', city: 'Indore', verified_source: 'IMC', last_verified_at: '2026-11-01' },
];

export const SosDrawer: React.FC<{ open: boolean; onClose: () => void; onNotify: (msg: string) => void }> = ({
  open,
  onClose,
  onNotify,
}) => {
  const { t } = useI18n();
  const [helplines, setHelplines] = useState<Helpline[]>(() => {
    try {
      const cached = localStorage.getItem('nagarseva_helplines_cache');
      return cached ? JSON.parse(cached) : OFFLINE_FALLBACK_HELPLINES;
    } catch {
      return OFFLINE_FALLBACK_HELPLINES;
    }
  });

  useEffect(() => {
    if (!open) return;
    apiFetch<{ helplines: Helpline[] }>('/civic/helplines')
      .then((r) => {
        if (r.helplines?.length) {
          setHelplines(r.helplines);
          localStorage.setItem('nagarseva_helplines_cache', JSON.stringify(r.helplines));
        }
      })
      .catch(() => {});
  }, [open]);

  if (!open) return null;

  const handleShareLocation = () => {
    if (!navigator.geolocation) {
      navigator.clipboard?.writeText('https://maps.google.com/?q=22.7196,75.8577');
      onNotify(t('sos.share_loc'));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const url = `https://maps.google.com/?q=${pos.coords.latitude.toFixed(6)},${pos.coords.longitude.toFixed(6)}`;
        navigator.clipboard?.writeText(url);
        onNotify(url);
      },
      () => {
        navigator.clipboard?.writeText('https://maps.google.com/?q=22.7196,75.8577');
        onNotify('https://maps.google.com/?q=22.7196,75.8577');
      }
    );
  };

  return (
    <div className="fixed inset-0 z-50 bg-[var(--bg-canvas)]/60 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4">
      <div className="w-full sm:max-w-lg max-h-[88dvh] rounded-t-2xl sm:rounded-2xl border border-[var(--border-subtle)] dark:border-[var(--surface-1)]/[0.08] bg-[var(--surface-1)] dark:bg-[#0f1624] flex flex-col overflow-hidden shadow-2xl">
        <div className="px-5 py-4 bg-[var(--status-danger)] text-white flex items-center justify-between">
          <div>
            <h2 className="text-base font-bold flex items-center gap-2">
              <ShieldAlert className="w-5 h-5" />
              {t('sos.title')}
            </h2>
            <p className="text-xs text-rose-100">{t('sos.subtitle')}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="min-w-10 min-h-10 rounded-xl bg-[var(--surface-1)]/15 flex items-center justify-center cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="panel-scroll p-4 space-y-3">
          <button
            type="button"
            onClick={handleShareLocation}
            className="w-full min-h-11 rounded-xl bg-[var(--status-danger-bg)] border border-[var(--status-danger)] text-[var(--status-danger)] font-semibold text-sm flex items-center justify-center gap-2 cursor-pointer"
          >
            <Share2 className="w-4 h-4" />
            {t('sos.share_loc')}
          </button>

          <div className="space-y-2">
            {helplines.map((h) => (
              <div
                key={h.id}
                className="rounded-xl border border-[var(--border-subtle)] p-3 flex items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <div className="text-sm font-bold truncate">{h.name}</div>
                  <div className="text-xs text-[var(--text-muted)]">
                    {h.city} · {h.verified_source} ({h.last_verified_at})
                  </div>
                </div>
                <a
                  href={`tel:${h.number}`}
                  className="shrink-0 min-h-10 px-3.5 rounded-xl bg-[var(--status-success)] hover:bg-[var(--status-success)] text-white font-mono-tabular text-sm font-bold inline-flex items-center gap-1.5"
                >
                  <PhoneCall className="w-3.5 h-3.5" />
                  {h.number}
                </a>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};
