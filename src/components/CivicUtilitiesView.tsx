import React, { useEffect, useState } from 'react';
import {
  Bar,
  BarChart,
  Cell,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  BarChart3,
  Building2,
  MapPin,
  MessageSquare,
  Navigation,
  Newspaper,
  Phone,
  Sparkles,
} from 'lucide-react';
import { apiFetch } from '../lib/api';
import type { User } from '../lib/types';
import { useI18n } from '../i18n';
import { LeafletMap } from './LeafletMap';

interface GlanceData {
  schemes: Array<{ id: string; title: string; topic: string; summary: string; eligibility: string; source_name: string; last_verified_at: string }>;
  news: Array<{ id: string; title: string; topic: string; summary: string; source_name: string; published_at: string }>;
  budget: Array<{ sector: string; sharePct: number; amountCr: number }>;
  taxDeadlines: Array<{ title: string; dueDate: string; note: string }>;
  dailyBriefing: string;
}

interface NearbyPlace {
  id: string;
  name: string;
  type: string;
  lat: number;
  lng: number;
  distanceMeters: number;
  openNow?: string;
  address: string;
}

interface PublicStats {
  totals: { total: number; pending: number; ongoing: number; resolved: number };
  byCategory: Array<{ category: string; total: number; resolved: number }>;
  byWard: Array<{ ward: string; total: number; resolved: number }>;
  slaCompliancePct: number;
  avgResolutionHours: number;
}

const CHART_COLORS = ['var(--accent-primary)', '#14B8A6', '#0284C7', 'var(--status-warning)', '#64748B'];

export const CivicUtilitiesView: React.FC<{ user: User | null; onNotify: (msg: string) => void }> = ({
  user,
  onNotify,
}) => {
  const { t, setLang, formatNumber } = useI18n();
  const [subTab, setSubTab] = useState<'glance' | 'nearme' | 'transparency' | 'ivr'>('glance');

  const [glance, setGlance] = useState<GlanceData | null>(null);
  const [places, setPlaces] = useState<NearbyPlace[]>([]);
  const [placeType, setPlaceType] = useState('all');
  const [nearMeView, setNearMeView] = useState<'split' | 'list' | 'map'>('split');
  const [stats, setStats] = useState<PublicStats | null>(null);

  const [ivrPhone, setIvrPhone] = useState(user?.phone || '+919826011001');
  const [callActive, setCallActive] = useState(false);
  const [callSeconds, setCallSeconds] = useState(0);
  const [speakerPulse, setSpeakerPulse] = useState(false);
  const [ivrPrompt, setIvrPrompt] = useState(
    'Welcome to NagarSeva Toll-Free 1800 Civic Desk. Press 1 Language, 2 File Complaint, 3 Track Ticket, 4 Order Water Tanker, 5 Emergency Numbers, 6 Ward Stats, 0 Operator.'
  );
  const [ivrVoiceNote, setIvrVoiceNote] = useState('Main road water valve leaking near Rajwada');
  const [smsText, setSmsText] = useState('STATUS NS-IND-2612-A4F91B');
  const [smsThread, setSmsThread] = useState<Array<{ direction: 'inbound' | 'outbound'; text: string; time: string }>>([
    { direction: 'outbound', text: 'NagarSeva SMS Desk ready. Send COMPLAINT <text>, STATUS <ticket_id>, TANKER, or HELP.', time: 'Now' },
  ]);
  const [logs, setLogs] = useState<{ calls: Array<Record<string, unknown>>; sms: Array<Record<string, unknown>> }>({
    calls: [],
    sms: [],
  });

  useEffect(() => {
    if (!callActive) return;
    const timer = setInterval(() => setCallSeconds((s) => s + 1), 1000);
    return () => clearInterval(timer);
  }, [callActive]);

  useEffect(() => {
    apiFetch<GlanceData>('/civic/glance').then(setGlance).catch(() => {});
    apiFetch<PublicStats>('/civic/stats/public').then(setStats).catch(() => {});
  }, []);

  useEffect(() => {
    if (!user) {
      setLogs({ calls: [], sms: [] });
      return;
    }
    apiFetch<{ calls: Array<Record<string, unknown>>; sms: Array<Record<string, unknown>> }>('/ivr/logs')
      .then(setLogs)
      .catch(() => {});
  }, [user]);

  useEffect(() => {
    apiFetch<{ places: NearbyPlace[] }>(`/civic/near-me?type=${placeType}`)
      .then((r) => setPlaces(r.places))
      .catch(() => {});
  }, [placeType]);

  const sendDtmf = async (digit: string) => {
    if (!callActive) {
      setCallActive(true);
      setCallSeconds(0);
    }
    if (digit === '0') {
      setIvrPrompt('Repeating menu: Press 1 Language (Hindi/English/Marathi), 2 Voice Complaint, 3 Track Ticket, 4 Order Tanker, or stay on line for Municipal Operator.');
      setSpeakerPulse(true);
      setTimeout(() => setSpeakerPulse(false), 1200);
      return;
    }
    try {
      const res = await apiFetch<{ prompt: string; lang: string; actionResult?: { updatedLang?: string; ticket_id?: string } }>('/ivr/dtmf', {
        method: 'POST',
        body: JSON.stringify({ phone: ivrPhone, digit, voiceText: ivrVoiceNote }),
      });
      setIvrPrompt(res.prompt);
      setSpeakerPulse(true);
      setTimeout(() => setSpeakerPulse(false), 1500);
      if ('speechSynthesis' in window) {
        window.speechSynthesis.cancel();
        window.speechSynthesis.speak(new SpeechSynthesisUtterance(res.prompt.slice(0, 180)));
      }
      if (res.actionResult?.updatedLang) {
        setLang(res.actionResult.updatedLang as Parameters<typeof setLang>[0]);
      }
      if (user) {
        const nextLogs = await apiFetch<{ calls: Array<Record<string, unknown>>; sms: Array<Record<string, unknown>> }>('/ivr/logs');
        setLogs(nextLogs);
      }
    } catch (e) {
      onNotify(e instanceof Error ? e.message : t('common.error_generic'));
    }
  };

  const sendSmsKeyword = async (e: React.FormEvent, overrideText?: string) => {
    e.preventDefault();
    const bodyText = (overrideText ?? smsText).trim();
    if (!bodyText) return;
    const nowTime = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    setSmsThread((prev) => [...prev, { direction: 'inbound', text: bodyText, time: nowTime }]);
    if (!overrideText) setSmsText('');
    try {
      const res = await apiFetch<{ reply: string }>('/sms/inbound', {
        method: 'POST',
        body: JSON.stringify({ phone: ivrPhone, text: bodyText }),
      });
      setSmsThread((prev) => [...prev, { direction: 'outbound', text: res.reply, time: nowTime }]);
      onNotify(res.reply);
      if (user) {
        const nextLogs = await apiFetch<{ calls: Array<Record<string, unknown>>; sms: Array<Record<string, unknown>> }>('/ivr/logs');
        setLogs(nextLogs);
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : t('common.error_generic'));
    }
  };

  return (
    <div className="space-y-4 pb-6">
      <div className="surface-card p-4">
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
          {(
            [
              { id: 'glance', key: 'civic.tab_glance', icon: Newspaper },
              { id: 'nearme', key: 'civic.tab_nearme', icon: MapPin },
              { id: 'transparency', key: 'civic.tab_transparency', icon: BarChart3 },
              { id: 'ivr', key: 'civic.tab_ivr', icon: Phone },
            ] as const
          ).map((tab) => {
            const Icon = tab.icon;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setSubTab(tab.id)}
                className={`min-h-10 px-3 rounded-xl text-xs font-semibold flex items-center gap-2 border cursor-pointer ${
                  subTab === tab.id
                    ? 'bg-[var(--accent-primary)] text-white border-[var(--accent-primary)]'
                    : 'bg-[var(--surface-2)] border-[var(--border-subtle)]'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span className="truncate">{t(tab.key)}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* GLANCE & SCHEMES */}
      {subTab === 'glance' && glance && (
        <div className="space-y-4">
          <div className="rounded-2xl border border-teal-200 bg-[var(--accent-soft)]/70 p-4 space-y-1">
            <div className="text-xs font-bold uppercase tracking-wider text-teal-800 flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5" />
              {t('civic.briefing_title')}
            </div>
            <p className="text-sm">{glance.dailyBriefing}</p>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
            <div className="lg:col-span-7 space-y-3">
              {glance.schemes.map((s) => (
                <div key={s.id} className="surface-card p-4 space-y-1.5">
                  <div className="flex items-center justify-between text-xs text-[var(--text-muted)]">
                    <span className="uppercase font-semibold">{s.topic}</span>
                    <span>
                      {s.source_name} · {t('civic.verified_at')} {s.last_verified_at}
                    </span>
                  </div>
                  <h3 className="font-bold text-base">{s.title}</h3>
                  <p className="text-sm text-[var(--text-secondary)]">{s.summary}</p>
                  <div className="text-xs text-[var(--text-muted)]">{s.eligibility}</div>
                </div>
              ))}
            </div>

            <div className="lg:col-span-5 space-y-4">
              <div className="surface-card p-4 space-y-3">
                <h3 className="text-sm font-bold">{t('civic.budget_title')}</h3>
                <div className="h-52 w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <PieChart>
                      <Pie data={glance.budget} dataKey="sharePct" nameKey="sector" innerRadius={40} outerRadius={72}>
                        {glance.budget.map((_, idx) => (
                          <Cell key={idx} fill={CHART_COLORS[idx % CHART_COLORS.length]} />
                        ))}
                      </Pie>
                      <Tooltip />
                    </PieChart>
                  </ResponsiveContainer>
                </div>
                <div className="space-y-1 text-xs">
                  {glance.budget.map((b, idx) => (
                    <div key={b.sector} className="flex items-center justify-between">
                      <span className="flex items-center gap-2">
                        <span className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: CHART_COLORS[idx % CHART_COLORS.length] }} />
                        {b.sector}
                      </span>
                      <span className="font-mono-tabular font-semibold">{b.sharePct}%</span>
                    </div>
                  ))}
                </div>
              </div>

              <div className="surface-card p-4 space-y-2">
                {glance.taxDeadlines.map((td) => (
                  <div key={td.title} className="text-xs border-b last:border-0 border-[var(--border-subtle)] pb-2 last:pb-0">
                    <div className="font-bold">{td.title}</div>
                    <div className="font-mono-tabular text-[var(--status-warning)]">{td.dueDate} · {td.note}</div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* WHAT'S NEAR ME (Full-Width Map + 44px Filter Chips) */}
      {subTab === 'nearme' && (
        <div className="space-y-4">
          <div className="surface-card p-3 sm:p-4 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap gap-2">
              {['all', 'water_atm', 'bus_stop', 'hospital', 'police', 'sanitation', 'shelter'].map((tp) => (
                <button
                  key={tp}
                  type="button"
                  onClick={() => setPlaceType(tp)}
                  className={`min-h-11 px-3.5 rounded-xl text-xs font-semibold capitalize border cursor-pointer ${
                    placeType === tp
                      ? 'bg-[var(--accent-primary)] text-white border-[var(--accent-primary)]'
                      : 'border-[var(--border-subtle)] bg-[var(--surface-1)]'
                  }`}
                >
                  {tp.replace('_', ' ')}
                </button>
              ))}
            </div>
            <div className="inline-flex rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] p-0.5 text-xs">
              {(['split', 'list', 'map'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setNearMeView(mode)}
                  className={`min-h-10 px-3 rounded-lg font-semibold capitalize cursor-pointer ${
                    nearMeView === mode ? 'bg-[var(--accent-primary)] text-white' : 'text-[var(--text-secondary)]'
                  }`}
                >
                  {mode}
                </button>
              ))}
            </div>
          </div>

          {nearMeView !== 'list' && (
            <div className="surface-card p-3 sm:p-4 w-full">
              <LeafletMap
                center={[22.7196, 75.8577]}
                markers={places.map((p) => ({
                  id: p.id,
                  lat: p.lat,
                  lng: p.lng,
                  label: `${p.name} (${p.distanceMeters}m)`,
                  color: '#0284C7',
                }))}
                className="h-80 w-full rounded-xl"
              />
            </div>
          )}

          {nearMeView !== 'map' && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 max-h-80 panel-scroll">
              {places.map((p) => (
                <div key={p.id} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] p-3 flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-sm font-bold truncate">{p.name}</div>
                    <div className="text-xs text-[var(--text-muted)]">
                      {p.address} · <span className="font-mono-tabular">{p.distanceMeters}m</span>
                      {' · '}
                      <span>{p.openNow}</span>
                    </div>
                  </div>
                  <a
                    href={`https://www.openstreetmap.org/?mlat=${p.lat}&mlon=${p.lng}#map=16/${p.lat}/${p.lng}`}
                    target="_blank"
                    rel="noreferrer"
                    className="shrink-0 min-h-11 px-3.5 rounded-xl bg-[var(--accent-primary)] text-white text-xs font-semibold inline-flex items-center gap-1"
                  >
                    <Navigation className="w-3.5 h-3.5" />
                    {t('civic.navigate')}
                  </a>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* TRANSPARENCY */}
      {subTab === 'transparency' && stats && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] p-4">
              <div className="text-xs text-[var(--text-muted)]">{t('home.kpi_submitted')}</div>
              <div className="text-2xl font-bold tabular-nums">{formatNumber(stats.totals.total)}</div>
            </div>
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] p-4">
              <div className="text-xs text-[var(--text-muted)]">{t('home.kpi_resolved')}</div>
              <div className="text-2xl font-bold tabular-nums text-[var(--status-success)]">{formatNumber(stats.totals.resolved)}</div>
            </div>
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] p-4">
              <div className="text-xs text-[var(--text-muted)]">{t('home.kpi_sla')}</div>
              <div className="text-2xl font-bold tabular-nums text-[var(--accent-primary)]">{stats.slaCompliancePct}%</div>
            </div>
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] p-4">
              <div className="text-xs text-[var(--text-muted)]">Avg SLA</div>
              <div className="text-2xl font-bold tabular-nums">{stats.avgResolutionHours}h</div>
            </div>
          </div>

          <div className="surface-card p-4">
            <h3 className="text-sm font-bold mb-3 flex items-center gap-2">
              <Building2 className="w-4 h-4 text-[var(--status-info)]" />
              {t('complaints.title')}
            </h3>
            <div className="h-64 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={stats.byCategory.slice(0, 6)}>
                  <XAxis dataKey="category" tick={{ fontSize: 11 }} />
                  <YAxis tick={{ fontSize: 11 }} />
                  <Tooltip />
                  <Bar dataKey="total" fill="var(--accent-primary)" radius={[6, 6, 0, 0]} />
                  <Bar dataKey="resolved" fill="#14B8A6" radius={[6, 6, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </div>
        </div>
      )}

      {/* IVR PHONE CALL + SMS CHAT THREAD */}
      {subTab === 'ivr' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          {/* Realistic Phone-Call UI */}
          <div className="lg:col-span-6 surface-card p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className={`w-3 h-3 rounded-full ${callActive ? (speakerPulse ? 'bg-emerald-400 animate-ping' : 'bg-[var(--status-success)]') : 'bg-slate-400'}`} />
                <span className="text-sm font-bold">{t('civic.ivr_dial')} (1800-NAGAR-SEVA)</span>
              </div>
              <div className="flex items-center gap-2">
                <span className="font-mono-tabular text-xs px-2 py-1 rounded bg-[var(--surface-2)]">
                  {String(Math.floor(callSeconds / 60)).padStart(2, '0')}:{String(callSeconds % 60).padStart(2, '0')}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setCallActive((v) => !v);
                    if (!callActive) setCallSeconds(0);
                  }}
                  className={`min-h-11 px-3 rounded-xl text-xs font-bold text-white cursor-pointer ${
                    callActive ? 'bg-[var(--status-danger)]' : 'bg-[#138808]'
                  }`}
                >
                  {callActive ? 'End Call' : 'Start Call'}
                </button>
              </div>
            </div>

            <input
              type="text"
              value={ivrPhone}
              onChange={(e) => setIvrPhone(e.target.value)}
              aria-label="Caller Phone"
              className="w-full min-h-11 px-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-2)] text-sm font-mono-tabular"
            />

            <div className="rounded-xl bg-[var(--bg-canvas)] text-emerald-300 p-3 text-xs font-mono-tabular min-h-20 space-y-1">
              <div className="text-[10px] uppercase tracking-wider text-[var(--text-muted)]">
                {speakerPulse ? '🔊 Speaking...' : callActive ? 'Call Connected' : 'Ready to Dial'}
              </div>
              <div>{ivrPrompt}</div>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {[
                { label: 'Hindi', digit: '1' },
                { label: 'English', digit: '7' },
                { label: 'Marathi', digit: '8' },
                { label: 'Repeat / Operator', digit: '0' },
              ].map((btn) => (
                <button
                  key={btn.label}
                  type="button"
                  onClick={() => sendDtmf(btn.digit)}
                  className="min-h-11 px-3 rounded-xl border border-[var(--border-subtle)] text-xs font-semibold cursor-pointer"
                >
                  {btn.label}
                </button>
              ))}
            </div>

            <div className="flex gap-2">
              <input
                type="text"
                value={ivrVoiceNote}
                onChange={(e) => setIvrVoiceNote(e.target.value)}
                placeholder="Speak / type voice complaint..."
                className="flex-1 min-h-11 px-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-2)] text-xs"
              />
              <button
                type="button"
                onClick={() => sendDtmf('2')}
                className="min-h-11 px-3 rounded-xl bg-[#FF9933] text-[var(--text-primary)] text-xs font-bold cursor-pointer"
              >
                File Voice (2)
              </button>
            </div>

            <div className="grid grid-cols-3 gap-2">
              {['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'].map((d) => (
                <button
                  key={d}
                  type="button"
                  onClick={() => sendDtmf(d === '*' || d === '#' ? '0' : d)}
                  className="min-h-12 rounded-xl border-2 border-[var(--ns-border-solid)] border-b-4 bg-[var(--ns-bg-elevated)] active:translate-y-[2px] active:border-b-2 font-display font-bold text-lg cursor-pointer"
                >
                  {d}
                </button>
              ))}
            </div>

            {logs.calls.length > 0 && (
              <div className="pt-2 border-t-2 border-[var(--ns-border-solid)] space-y-1">
                <div className="text-[11px] font-bold uppercase" style={{ color: 'var(--ns-text-muted)' }}>
                  Call Log
                </div>
                <div className="max-h-24 panel-scroll space-y-1">
                  {logs.calls.slice(0, 4).map((c, idx) => (
                    <div key={idx} className="text-[11px] font-mono-tabular flex justify-between gap-2">
                      <span className="truncate">{String(c.phone || ivrPhone)} · {String(c.selected_lang || 'hi')}</span>
                      <span className="shrink-0 font-bold">{String(c.status || 'completed')}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* SMS Inbox with Message Bubbles */}
          <div className="lg:col-span-6 surface-card p-4 flex flex-col justify-between gap-3">
            <div className="space-y-2">
              <div className="text-sm font-bold flex items-center gap-2">
                <MessageSquare className="w-4 h-4 text-[var(--accent-primary)]" />
                {t('civic.sms_send')}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {[
                  'COMPLAINT Water leak near Rajwada',
                  'STATUS NS-IND-2612-A4F91B',
                  'TANKER',
                  'HELP',
                ].map((kw) => (
                  <button
                    key={kw}
                    type="button"
                    onClick={(e) => sendSmsKeyword(e, kw)}
                    className="min-h-10 px-2.5 rounded-full border border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[11px] font-mono-tabular font-semibold cursor-pointer"
                  >
                    {kw}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex-1 min-h-56 max-h-72 panel-scroll space-y-2 p-2 rounded-xl bg-[var(--surface-2)] border border-[var(--border-subtle)]">
              {smsThread.map((msg, idx) => (
                <div key={idx} className={`flex flex-col ${msg.direction === 'inbound' ? 'items-end' : 'items-start'}`}>
                  <div
                    className={`max-w-[85%] rounded-2xl px-3 py-2 text-xs leading-relaxed ${
                      msg.direction === 'inbound'
                        ? 'bg-[var(--accent-primary)] text-white'
                        : 'bg-[var(--surface-1)] border border-[var(--border-subtle)] text-[var(--text-primary)]'
                    }`}
                  >
                    {msg.text}
                  </div>
                  <span className="text-[10px] text-[var(--text-muted)] mt-0.5 px-1">{msg.time}</span>
                </div>
              ))}
              {logs.sms.slice(0, 3).map((s, idx) => (
                <div key={`db-${idx}`} className="text-[11px] text-[var(--text-muted)] font-mono-tabular px-1">
                  [{String(s.direction)}] {String(s.body)}
                </div>
              ))}
            </div>

            <form onSubmit={(e) => sendSmsKeyword(e)} className="flex gap-2">
              <input
                type="text"
                value={smsText}
                onChange={(e) => setSmsText(e.target.value)}
                placeholder="Type COMPLAINT / STATUS <id> / TANKER / HELP"
                className="flex-1 min-h-11 px-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-2)] text-sm font-mono-tabular"
              />
              <button type="submit" className="min-h-11 px-4 rounded-xl bg-[var(--accent-primary)] text-white text-xs font-semibold cursor-pointer">
                {t('ai.send')}
              </button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
