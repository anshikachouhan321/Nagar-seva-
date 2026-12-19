import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  CloudRain,
  Compass,
  Droplets,
  PlusCircle,
  Search,
  ShieldAlert,
  Sun,
  ThumbsUp,
  Trophy,
  Wind,
} from 'lucide-react';
import { apiFetch } from '../lib/api';
import type { Complaint, User, WeatherAqiData } from '../lib/types';
import { useI18n } from '../i18n';
import {
  CivicWheelMark,
  CountUpNumber,
  EmptyState,
  ErrorBanner,
  GameButton,
  LifecycleFlow,
  RankMedal,
  SkeletonList,
  SlaRingGauge,
  SpotlightCard,
} from './ui/GameUI';

export type AppTab = 'home' | 'complaints' | 'file' | 'water' | 'civic' | 'ops' | 'profile';

interface NoticeItem {
  id: string;
  kind: string;
  title_en: string;
  summary_en: string;
  last_verified_at: string;
}

interface HomeViewProps {
  user: User | null;
  onNavigate: (tab: AppTab) => void;
  onOpenTicket: (id: string) => void;
  onOpenSos: () => void;
  onNotify?: (msg: string) => void;
}

const WEATHER_REGIONS: Array<{ label: string; city: string; lat: number; lng: number }> = [
  { label: 'Indore · Ward 12', city: 'Indore', lat: 22.7196, lng: 75.8577 },
  { label: 'Bhagirathpura · Ward 4', city: 'Indore - Bhagirathpura', lat: 22.7435, lng: 75.8572 },
  { label: 'Vijay Nagar · Ward 3', city: 'Indore - Vijay Nagar', lat: 22.7524, lng: 75.8955 },
  { label: 'Bhopal', city: 'Bhopal', lat: 23.2599, lng: 77.4126 },
  { label: 'Ujjain', city: 'Ujjain', lat: 23.1765, lng: 75.7885 },
];

const AQI_META: Record<WeatherAqiData['aqiCategory'], { bg: string; label: string; tip: string }> = {
  good: { bg: 'var(--success)', label: 'Good', tip: 'Air quality is clean for outdoor work.' },
  moderate: { bg: 'var(--warning)', label: 'Moderate', tip: 'Sensitive groups should limit long exertion.' },
  poor: { bg: 'var(--warning)', label: 'Poor', tip: 'Wear a mask near heavy traffic corridors.' },
  severe: { bg: 'var(--danger)', label: 'Severe', tip: 'Avoid outdoor exertion; keep windows closed.' },
};

function deriveWeatherWarning(w: WeatherAqiData | null): string | null {
  if (!w) return null;
  const tomorrow = w.forecast?.[1];
  if (tomorrow && tomorrow.rainPct >= 45) {
    return 'Rain expected tomorrow: clear drains near your home.';
  }
  if (w.temperatureC >= 38) {
    return 'High heat alert: carry water and avoid midday sun.';
  }
  if (w.aqi >= 150) {
    return 'Elevated AQI: avoid burning waste and wear a mask outdoors.';
  }
  return w.alerts?.[0] || null;
}

export const HomeView: React.FC<HomeViewProps> = ({
  user,
  onNavigate,
  onOpenTicket,
  onOpenSos,
}) => {
  const { t, formatNumber } = useI18n();
  const [weather, setWeather] = useState<WeatherAqiData | null>(null);
  const [weatherLoading, setWeatherLoading] = useState(true);
  const [weatherDetails, setWeatherDetails] = useState(false);
  const [weatherRegion, setWeatherRegion] = useState('Indore · Ward 12');
  const [wxOverride, setWxOverride] = useState<'auto' | 'snow' | 'fire' | 'rain' | 'leaf'>('auto');

  const [panelTab, setPanelTab] = useState<'ward' | 'notices' | 'leaders'>('ward');
  const [wardComplaints, setWardComplaints] = useState<Complaint[]>([]);
  const [publicStats, setPublicStats] = useState<{
    totals: { total: number; pending: number; ongoing: number; resolved: number };
    slaCompliancePct: number;
  } | null>(null);
  const [notices, setNotices] = useState<NoticeItem[]>([]);
  const [topCitizens, setTopCitizens] = useState<
    Array<{ id: string; username: string; full_name: string; points: number; rank: number }>
  >([]);
  const [panelLoading, setPanelLoading] = useState(true);
  const [panelError, setPanelError] = useState<string | null>(null);
  const [trackCode, setTrackCode] = useState('');
  const [trackedInfo, setTrackedInfo] = useState<{ ticket_id: string; status: string; title: string } | null>(null);
  const [trackLoading, setTrackLoading] = useState(false);

  const handleQuickTrack = async (e: React.FormEvent) => {
    e.preventDefault();
    const code = trackCode.trim();
    if (!code) return;
    setTrackLoading(true);
    try {
      const r = await apiFetch<{ complaint: { ticket_id: string; status: string; title: string } }>(
        `/complaints/track/${encodeURIComponent(code)}`
      );
      setTrackedInfo(r.complaint);
    } catch {
      setTrackedInfo(null);
    } finally {
      setTrackLoading(false);
    }
  };

  const lifecycleStep = trackedInfo
    ? ['resolved', 'closed'].includes(trackedInfo.status)
      ? 3
      : ['in_progress', 'citizen_verification'].includes(trackedInfo.status)
        ? 2
        : trackedInfo.status === 'assigned'
          ? 1
          : 0
    : 2;

  useEffect(() => {
    const reg = WEATHER_REGIONS.find((r) => r.label === weatherRegion) || WEATHER_REGIONS[0];
    setWeatherLoading(true);
    apiFetch<{ weather: WeatherAqiData }>(
      `/civic/weather?lat=${reg.lat}&lng=${reg.lng}&city=${encodeURIComponent(reg.city)}`
    )
      .then((r) => setWeather(r.weather))
      .catch(() => {})
      .finally(() => setWeatherLoading(false));
  }, [weatherRegion]);

  const loadHomePanel = useCallback(() => {
    setPanelLoading(true);
    setPanelError(null);
    Promise.all([
      apiFetch<{ items: Complaint[] }>('/complaints?sort=priority&limit=3'),
      apiFetch<{ totals: { total: number; pending: number; ongoing: number; resolved: number }; slaCompliancePct: number }>(
        '/civic/stats/public'
      ),
      apiFetch<{ items: NoticeItem[] }>('/civic/glance'),
      apiFetch<{ leaderboard: typeof topCitizens }>('/gamification/leaderboard?type=citizen'),
    ])
      .then(([compRes, statsRes, glanceRes, lbRes]) => {
        setWardComplaints(compRes.items.slice(0, 3));
        setPublicStats(statsRes);
        setNotices((glanceRes.items || []).slice(0, 4));
        setTopCitizens((lbRes.leaderboard || []).slice(0, 3));
      })
      .catch((e) => setPanelError(e instanceof Error ? e.message : t('common.error_generic')))
      .finally(() => setPanelLoading(false));
  }, [t]);

  useEffect(() => {
    loadHomePanel();
  }, [loadHomePanel]);

  const firstName = user?.full_name?.split(' ')[0] || '';
  const aqiInfo = weather ? AQI_META[weather.aqiCategory] || AQI_META.moderate : AQI_META.good;
  const warningText = deriveWeatherWarning(weather);
  const autoMood: 'snow' | 'fire' | 'rain' | 'leaf' = !weather
    ? 'leaf'
    : weather.temperatureC <= 18
      ? 'snow'
      : weather.temperatureC >= 34
        ? 'fire'
        : weather.rainChancePct >= 45
          ? 'rain'
          : 'leaf';
  const wxMood = wxOverride === 'auto' ? autoMood : wxOverride;
  const wxParticleClass =
    wxMood === 'snow'
      ? 'wx-particle-snow'
      : wxMood === 'fire'
        ? 'wx-particle-fire'
        : wxMood === 'rain'
          ? 'wx-particle-rain'
          : 'wx-particle-leaf';

  return (
    <div className="max-w-5xl mx-auto space-y-6 pb-20 lg:pb-8 animate-fade-up snap-y snap-proximity">
      {/* ============================================================
          STAGE 1: INITIAL FOCUS — NAMASTE GREETING, BOLD AQI & TOP 3 ACTIONS
         ============================================================ */}
      <section className="snap-start space-y-4">
        {/* Animated Namaste Greeting Header */}
        <div
          className="theme-glass px-4 py-3.5 flex flex-wrap items-center justify-between gap-3"
          style={{ borderRadius: 'var(--radius-lg)' }}
        >
          <div className="flex items-center gap-3.5 min-w-0">
            <div className="relative w-14 h-14 flex items-center justify-center shrink-0">
              <span
                className="namaste-halo absolute inset-0 rounded-full"
                style={{
                  background: 'radial-gradient(circle, rgba(255,153,51,0.38) 0%, rgba(19,136,8,0.2) 65%, transparent 100%)',
                }}
                aria-hidden="true"
              />
              <span
                style={{
                  backgroundColor: 'var(--surface-1)',
                  borderColor: 'var(--border-subtle)',
                  borderRadius: 'var(--radius-md)',
                  boxShadow: 'var(--shadow-sm)',
                  color: 'var(--accent-primary)',
                }}
                className="relative w-13 h-13 border flex items-center justify-center"
              >
                <svg viewBox="0 0 96 96" className="w-10 h-10" fill="none" aria-hidden="true">
                  <g className="namaste-rays">
                    <path d="M48 10v10" stroke="#FF9933" strokeWidth="3.5" strokeLinecap="round" />
                    <path d="M26 19l6 8" stroke="#FF9933" strokeWidth="3" strokeLinecap="round" />
                    <path d="M70 19l-6 8" stroke="#138808" strokeWidth="3" strokeLinecap="round" />
                    <path d="M16 34l9 4" stroke="#FF9933" strokeWidth="2.6" strokeLinecap="round" />
                    <path d="M80 34l-9 4" stroke="#138808" strokeWidth="2.6" strokeLinecap="round" />
                  </g>
                  <path
                    className="namaste-left"
                    d="M47 28c-2.6 0-4.5 2-4.5 4.6v25.6l-9.2-6c-2-1.3-4.6-.8-5.9 1.1-1.3 1.9-.9 4.5.9 5.9l15.4 12.1c1 .8 2.1 1.2 3.3 1.2V28Z"
                    fill="var(--accent-soft)"
                    stroke="var(--accent-primary)"
                    strokeWidth="2.6"
                    strokeLinejoin="round"
                  />
                  <path
                    className="namaste-right"
                    d="M49 28c2.6 0 4.5 2 4.5 4.6v25.6l9.2-6c2-1.3 4.6-.8 5.9 1.1 1.3 1.9.9 4.5-.9 5.9L52.3 71.3c-1 .8-2.1 1.2-3.3 1.2V28Z"
                    fill="var(--accent-soft)"
                    stroke="var(--accent-primary)"
                    strokeWidth="2.6"
                    strokeLinejoin="round"
                  />
                  <rect x="36" y="74" width="24" height="6" rx="3" fill="#FF9933" opacity="0.95" />
                </svg>
              </span>
            </div>

            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h1 className="text-lg sm:text-xl font-bold leading-tight truncate" style={{ color: 'var(--text-primary)' }}>
                  {firstName ? `नमस्ते · Namaste, ${firstName}` : `नमस्ते · Namaste`}
                </h1>
                <span
                  style={{
                    backgroundColor: 'var(--status-success-bg)',
                    color: 'var(--status-success)',
                  }}
                  className="hidden sm:inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wide"
                >
                  <span style={{ backgroundColor: 'var(--status-success)' }} className="w-1.5 h-1.5 rounded-full live-dot" />
                  Live
                </span>
              </div>
              <p className="text-xs truncate" style={{ color: 'var(--text-muted)' }}>
                {weatherRegion} · Civic Services &amp; Water Crisis Desk
              </p>
            </div>
          </div>

          <select
            value={weatherRegion}
            onChange={(e) => setWeatherRegion(e.target.value)}
            aria-label="City or Ward"
            style={{
              backgroundColor: 'var(--surface-1)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-primary)',
              borderRadius: 'var(--radius-sm)',
            }}
            className="min-h-9 px-2.5 border text-xs font-semibold cursor-pointer"
          >
            {WEATHER_REGIONS.map((r) => (
              <option key={r.label} value={r.label}>
                {r.label}
              </option>
            ))}
          </select>
        </div>

        {/* Bold Compact AQI + Weather Strip */}
        <div
          className="relative theme-glass overflow-hidden"
          style={{ borderRadius: 'var(--radius-lg)' }}
        >
          <div className="h-1.5 w-full tricolor-bar relative z-10" aria-hidden="true" />
          <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden="true">
            {Array.from({ length: 10 }).map((_, i) => (
              <span
                key={i}
                className={wxParticleClass}
                style={{
                  left: `${(i * 9.5 + 4) % 94}%`,
                  animationDelay: `${(i % 5) * 0.45}s`,
                }}
              />
            ))}
          </div>

          {weatherLoading && !weather ? (
            <div className="p-5">
              <div className="h-12 w-2/3 animate-pulse" style={{ backgroundColor: 'var(--surface-2)', borderRadius: 'var(--radius-sm)' }} />
            </div>
          ) : weather ? (
            <div className="relative z-10 px-5 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div className="flex items-center gap-4">
                <div className="text-4xl sm:text-5xl font-extrabold tabular-nums leading-none tracking-tight" style={{ color: 'var(--text-primary)' }}>
                  {weather.temperatureC}°C
                </div>
                <div>
                  <div className="text-[11px] font-bold uppercase tracking-wider" style={{ color: 'var(--accent-primary)' }}>
                    Live Air &amp; Weather
                  </div>
                  <div className="text-xs font-medium" style={{ color: 'var(--text-muted)' }}>
                    Feels like {weather.feelsLikeC}°C · {weather.humidityPct}% humidity
                  </div>
                </div>
              </div>

              <div className="flex flex-col sm:items-end gap-1">
                <span
                  style={{ backgroundColor: aqiInfo.bg, color: '#ffffff' }}
                  className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full text-sm font-bold shadow-sm self-start sm:self-end"
                >
                  <Wind className="w-4 h-4" />
                  <span className="tabular-nums">AQI {weather.aqi}</span>
                  <span>· {aqiInfo.label}</span>
                </span>
                <div className="text-xs font-medium sm:text-right" style={{ color: 'var(--text-secondary)' }}>
                  {aqiInfo.tip}
                </div>
              </div>
            </div>
          ) : (
            <div className="p-4 text-xs" style={{ color: 'var(--text-muted)' }}>
              Weather offline — showing cached baseline
            </div>
          )}

          {warningText && (
            <div
              style={{
                borderTop: '1px solid var(--border-subtle)',
                backgroundColor: 'var(--status-warning-bg)',
                color: 'var(--status-warning)',
              }}
              className="px-5 py-2 flex items-center gap-2 text-xs font-semibold relative z-10"
            >
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span className="truncate">{warningText}</span>
            </div>
          )}
        </div>

        {/* 3 Bold, Highlighted Primary Actions: File Complaint · Order Water Tanker · Track Ticket */}
        <div className="grid grid-cols-1 md:grid-cols-12 gap-3.5">
          {/* 1. FILE COMPLAINT (Bold Primary CTA) */}
          <button
            type="button"
            onClick={() => onNavigate('file')}
            style={{
              background: 'var(--accent-gradient)',
              color: 'var(--text-on-accent)',
              borderRadius: 'var(--radius-lg)',
              boxShadow: 'var(--accent-glow)',
            }}
            className="md:col-span-6 p-5 text-left flex items-center justify-between gap-4 cursor-pointer transition-transform active:translate-y-0.5 hover:opacity-95"
          >
            <div className="space-y-1.5">
              <span className="inline-block text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full bg-white/20">
                Primary Action
              </span>
              <div className="text-xl sm:text-2xl font-extrabold leading-tight">
                {t('home.file_cta')}
              </div>
              <p className="text-xs opacity-90">
                Photo, voice or GPS — auto-routed with SLA timer
              </p>
            </div>
            <div className="w-12 h-12 rounded-2xl bg-white/20 flex items-center justify-center shrink-0">
              <PlusCircle className="w-7 h-7" />
            </div>
          </button>

          {/* 2. ORDER WATER TANKER (Bold Secondary Hero Card) */}
          <button
            type="button"
            onClick={() => onNavigate('water')}
            style={{
              backgroundColor: 'var(--status-info-bg)',
              borderColor: 'var(--status-info)',
              color: 'var(--text-primary)',
              borderRadius: 'var(--radius-lg)',
              boxShadow: 'var(--shadow-md)',
            }}
            className="md:col-span-6 border-2 p-5 text-left flex items-center justify-between gap-4 cursor-pointer transition-transform active:translate-y-0.5 hover:opacity-95"
          >
            <div className="space-y-1.5">
              <span
                className="inline-block text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full"
                style={{ backgroundColor: 'var(--status-info)', color: '#ffffff' }}
              >
                Smart Pooling
              </span>
              <div className="text-xl sm:text-2xl font-extrabold leading-tight" style={{ color: 'var(--status-info)' }}>
                {t('home.tanker_cta')}
              </div>
              <p className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                1,000–10,000L · Live GPS tracking &amp; ward batching
              </p>
            </div>
            <div
              className="w-12 h-12 rounded-2xl flex items-center justify-center shrink-0"
              style={{ backgroundColor: 'var(--status-info)', color: '#ffffff' }}
            >
              <Droplets className="w-7 h-7" />
            </div>
          </button>

          {/* 3. TRACK COMPLAINT (Bold Full-Width Inline Lookup) */}
          <div
            className="md:col-span-12 theme-card p-4 sm:p-5 space-y-2.5"
            style={{ borderRadius: 'var(--radius-lg)', boxShadow: 'var(--shadow-md)' }}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Search className="w-4 h-4" style={{ color: 'var(--accent-primary)' }} />
                <span className="text-sm font-bold" style={{ color: 'var(--text-primary)' }}>
                  Track Your Complaint Live
                </span>
              </div>
              <button
                type="button"
                onClick={() => onNavigate('complaints')}
                style={{ color: 'var(--accent-primary)' }}
                className="text-xs font-semibold hover:underline cursor-pointer"
              >
                View all tickets →
              </button>
            </div>
            <form onSubmit={handleQuickTrack} className="flex items-center gap-2">
              <input
                type="text"
                value={trackCode}
                onChange={(e) => setTrackCode(e.target.value)}
                placeholder="Enter Ticket ID (e.g. NS-IND-2612-A4F91B)"
                style={{
                  backgroundColor: 'var(--surface-2)',
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-primary)',
                  borderRadius: 'var(--radius-sm)',
                }}
                className="flex-1 min-h-11 px-3.5 border text-sm font-mono-tabular"
              />
              <button
                type="submit"
                disabled={trackLoading}
                style={{
                  backgroundColor: 'var(--accent-primary)',
                  color: 'var(--text-on-accent)',
                  borderRadius: 'var(--radius-sm)',
                }}
                className="min-h-11 px-5 text-sm font-bold cursor-pointer"
              >
                {trackLoading ? t('common.loading') : 'Track'}
              </button>
            </form>
            {trackedInfo && (
              <div
                style={{
                  backgroundColor: 'var(--surface-2)',
                  borderColor: 'var(--accent-primary)',
                  borderRadius: 'var(--radius-sm)',
                }}
                className="border px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs animate-fade-up"
              >
                <span className="font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
                  <span className="font-mono-tabular" style={{ color: 'var(--accent-primary)' }}>{trackedInfo.ticket_id}</span> · {trackedInfo.title}
                </span>
                <span className="shrink-0 font-bold uppercase" style={{ color: 'var(--status-success)' }}>
                  {t(`status.${trackedInfo.status}`)}
                </span>
              </div>
            )}
          </div>
        </div>

        {/* Clean Scroll Cue */}
        <div className="flex justify-center pt-1">
          <button
            type="button"
            onClick={() => document.getElementById('home-details-stage')?.scrollIntoView({ behavior: 'smooth' })}
            style={{
              backgroundColor: 'var(--surface-1)',
              borderColor: 'var(--border-subtle)',
              color: 'var(--text-secondary)',
              borderRadius: 'var(--radius-pill)',
            }}
            className="inline-flex items-center gap-1.5 px-4 py-1.5 border text-xs font-semibold cursor-pointer hover:opacity-90"
          >
            <span>Scroll for 5-Day Forecast, Ward Pulse &amp; SOS</span>
            <ChevronDown className="w-3.5 h-3.5" />
          </button>
        </div>
      </section>

      {/* ============================================================
          STAGE 2: SCROLL DOWN — 5-DAY FORECAST, LIFECYCLE & MORE SERVICES
         ============================================================ */}
      <section id="home-details-stage" className="snap-start space-y-4 pt-2">
        {weather && (
          <div className="theme-card p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="text-[11px] font-bold uppercase tracking-wider" style={{ color: 'var(--accent-primary)' }}>
                  5-Day Outlook
                </div>
                <h2 className="text-base font-bold" style={{ color: 'var(--text-primary)' }}>
                  Forecast &amp; Atmospheric Details
                </h2>
              </div>
              <button
                type="button"
                onClick={() => {
                  const order: Array<'auto' | 'snow' | 'fire' | 'rain' | 'leaf'> = ['auto', 'snow', 'fire', 'rain', 'leaf'];
                  setWxOverride((prev) => order[(order.indexOf(prev) + 1) % order.length]);
                }}
                style={{
                  backgroundColor: 'var(--surface-2)',
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-secondary)',
                  borderRadius: 'var(--radius-pill)',
                }}
                className="text-[11px] font-semibold px-3 py-1 border cursor-pointer"
              >
                Effect: {wxOverride === 'auto' ? `Auto (${wxMood})` : wxMood}
              </button>
            </div>

            <div className="grid grid-cols-5 gap-2">
              {(weather.forecast || []).slice(0, 5).map((d, idx) => (
                <div
                  key={d.day}
                  className="px-2 py-2.5 text-center border transition-colors"
                  style={{
                    borderRadius: 'var(--radius-sm)',
                    backgroundColor: idx === 0 ? 'var(--accent-soft)' : 'var(--surface-2)',
                    borderColor: idx === 0 ? 'var(--accent-primary)' : 'var(--border-subtle)',
                  }}
                >
                  <div className="text-[11px] font-bold" style={{ color: idx === 0 ? 'var(--accent-primary)' : 'var(--text-secondary)' }}>
                    {idx === 0 ? 'Today' : d.day}
                  </div>
                  <div className="my-1.5 flex justify-center">
                    {d.rainPct >= 40 ? (
                      <CloudRain className="w-4 h-4" style={{ color: 'var(--status-info)' }} />
                    ) : (
                      <Sun className="w-4 h-4" style={{ color: 'var(--status-warning)' }} />
                    )}
                  </div>
                  <div className="text-xs font-bold tabular-nums" style={{ color: 'var(--text-primary)' }}>
                    {d.maxC}° <span style={{ color: 'var(--text-muted)' }}>{d.minC}°</span>
                  </div>
                  <div className="mt-1.5 h-1 w-full rounded-full overflow-hidden" style={{ backgroundColor: 'var(--border-subtle)' }}>
                    <div className="h-full" style={{ width: `${Math.min(100, d.rainPct)}%`, backgroundColor: 'var(--accent-primary)' }} />
                  </div>
                </div>
              ))}
            </div>

            <button
              type="button"
              onClick={() => setWeatherDetails((v) => !v)}
              style={{ color: 'var(--accent-primary)' }}
              className="text-xs font-semibold hover:underline inline-flex items-center gap-1 cursor-pointer"
            >
              <span>Atmospheric Details</span>
              {weatherDetails ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            </button>

            {weatherDetails && (
              <div
                className="text-xs font-semibold tabular-nums flex flex-wrap items-center gap-4 px-3 py-2 border"
                style={{
                  backgroundColor: 'var(--surface-2)',
                  borderColor: 'var(--border-subtle)',
                  color: 'var(--text-primary)',
                  borderRadius: 'var(--radius-sm)',
                }}
              >
                <span>Humidity {weather.humidityPct}%</span>
                <span>Wind {weather.windKph} km/h</span>
                <span>Rain Chance {weather.rainChancePct}%</span>
                <span>Source: {weather.source}</span>
              </div>
            )}
          </div>
        )}

        <div className="theme-card p-5 space-y-4">
          <LifecycleFlow activeStep={lifecycleStep} />
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <GameButton
              variant="outline"
              className="liquid-wave-card"
              icon={<CheckCircle2 className="w-4 h-4" />}
              onClick={() => onNavigate('complaints')}
            >
              {t('nav.complaints')}
            </GameButton>
            <GameButton
              variant="outline"
              className="liquid-wave-card"
              icon={<Compass className="w-4 h-4" />}
              onClick={() => onNavigate('civic')}
            >
              {t('nav.civic')}
            </GameButton>
            <GameButton
              variant="sos"
              className="liquid-wave-card"
              icon={<ShieldAlert className="w-4 h-4" />}
              onClick={onOpenSos}
            >
              {t('topbar.sos')}
            </GameButton>
          </div>
        </div>
      </section>

      {/* ============================================================
          STAGE 3: WARD PULSE, CITY NOTICES & TOP CITIZENS
         ============================================================ */}
      <section className="snap-start space-y-4 pt-2">
        <SpotlightCard className="p-5 space-y-3.5">
          <div className="flex items-center justify-between gap-2">
            <div>
              <div className="text-[11px] font-bold uppercase tracking-wider" style={{ color: 'var(--accent-primary)' }}>
                Community &amp; Transparency
              </div>
              <h2 className="text-base sm:text-lg font-bold" style={{ color: 'var(--text-primary)' }}>
                Ward Pulse &amp; City Notices
              </h2>
            </div>
          </div>
          <div
            style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
            className="grid grid-cols-3 gap-1 p-1 rounded-lg border"
          >
            {(
              [
                { id: 'ward', label: 'My ward' },
                { id: 'notices', label: 'City notices' },
                { id: 'leaders', label: 'Top citizens' },
              ] as const
            ).map((tb) => (
              <button
                key={tb.id}
                type="button"
                onClick={() => setPanelTab(tb.id)}
                style={
                  panelTab === tb.id
                    ? { backgroundColor: 'var(--surface)', color: 'var(--text)' }
                    : { color: 'var(--text-muted)' }
                }
                className="min-h-8 rounded-md text-xs font-semibold cursor-pointer transition-colors"
              >
                {tb.label}
              </button>
            ))}
          </div>

          {panelLoading ? (
            <SkeletonList rows={3} />
          ) : panelError ? (
            <ErrorBanner message={panelError} retryLabel={t('common.retry')} onRetry={loadHomePanel} />
          ) : (
            <div className="max-h-72 panel-scroll space-y-2.5 pr-0.5">
              {panelTab === 'ward' && (
                <>
                  {publicStats && (
                    <div className="space-y-2">
                      <div className="rounded-lg border p-2.5 flex items-center justify-between gap-3" style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-2)' }}>
                        <SlaRingGauge pct={publicStats.slaCompliancePct} label="City SLA Compliance" />
                        <span className="text-xs font-semibold tabular-nums" style={{ color: 'var(--text-muted)' }}>
                          <CountUpNumber value={publicStats.totals.total} /> total
                        </span>
                      </div>
                      <div className="grid grid-cols-3 gap-2 text-center">
                      <div
                        style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-2)' }}
                        className="rounded-lg border py-1.5 px-2"
                      >
                        <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>Pending</div>
                        <div className="text-lg font-semibold tabular-nums">
                          <CountUpNumber value={publicStats.totals.pending} />
                        </div>
                      </div>
                      <div
                        style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-2)' }}
                        className="rounded-lg border py-1.5 px-2"
                      >
                        <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>Ongoing</div>
                        <div className="text-lg font-semibold tabular-nums" style={{ color: 'var(--accent)' }}>
                          <CountUpNumber value={publicStats.totals.ongoing} />
                        </div>
                      </div>
                      <div
                        style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-2)' }}
                        className="rounded-lg border py-1.5 px-2"
                      >
                        <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>Resolved</div>
                        <div className="text-lg font-semibold tabular-nums" style={{ color: 'var(--success)' }}>
                          <CountUpNumber value={publicStats.totals.resolved} />
                        </div>
                      </div>
                    </div>
                    </div>
                  )}

                  {wardComplaints.length === 0 ? (
                    <EmptyState title={t('complaints.empty')} actionLabel={t('home.file_cta')} onAction={() => onNavigate('file')} />
                  ) : (
                    wardComplaints.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => onOpenTicket(c.id)}
                        style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)' }}
                        className="w-full rounded-lg border p-3 text-left flex items-center justify-between gap-2 hover:border-[var(--accent)] cursor-pointer transition-colors"
                      >
                        <div className="min-w-0">
                          <div className="text-[11px] font-mono-tabular font-medium" style={{ color: 'var(--text-muted)' }}>
                            {c.ticket_id} · {c.ward_name}
                          </div>
                          <div className="text-sm font-semibold truncate">{c.title}</div>
                        </div>
                        <span
                          style={{ backgroundColor: 'var(--surface-2)', color: 'var(--text)' }}
                          className="shrink-0 inline-flex items-center gap-1 px-2 py-1 rounded-md text-xs font-semibold tabular-nums"
                        >
                          <ThumbsUp className="w-3 h-3" />+{formatNumber(c.supporters_count)}
                        </span>
                      </button>
                    ))
                  )}
                </>
              )}

              {panelTab === 'notices' && (
                notices.length === 0 ? (
                  <EmptyState title="No city notices yet" />
                ) : (
                  notices.map((n) => (
                    <button
                      key={n.id}
                      type="button"
                      onClick={() => onNavigate('civic')}
                      style={{ borderColor: 'var(--border)' }}
                      className="w-full rounded-lg border p-3 text-left space-y-1 hover:border-[var(--accent)] cursor-pointer"
                    >
                      <div className="flex items-center justify-between gap-2 text-[11px] font-semibold uppercase" style={{ color: 'var(--accent)' }}>
                        <span>{n.kind}</span>
                        <span className="font-mono-tabular" style={{ color: 'var(--text-muted)' }}>{n.last_verified_at}</span>
                      </div>
                      <div className="text-sm font-semibold truncate">{n.title_en}</div>
                      <div className="text-xs truncate" style={{ color: 'var(--text-muted)' }}>{n.summary_en}</div>
                    </button>
                  ))
                )
              )}

              {panelTab === 'leaders' && (
                topCitizens.length === 0 ? (
                  <EmptyState title="Leaderboard updating" icon={<Trophy className="w-5 h-5" />} />
                ) : (
                  topCitizens.map((row) => (
                    <div
                      key={row.id}
                      style={{ borderColor: 'var(--border)' }}
                      className="rounded-lg border p-3 flex items-center justify-between gap-3"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <RankMedal rank={row.rank} />
                        <div className="min-w-0">
                          <div className="text-sm font-semibold truncate">{row.full_name}</div>
                          <div className="text-xs truncate" style={{ color: 'var(--text-muted)' }}>@{row.username}</div>
                        </div>
                      </div>
                      <span className="text-sm font-semibold tabular-nums shrink-0" style={{ color: 'var(--accent)' }}>
                        {formatNumber(row.points)} pts
                      </span>
                    </div>
                  ))
                )
              )}
            </div>
          )}

          <div className="pt-1 flex justify-end">
            <button
              type="button"
              onClick={() => onNavigate(panelTab === 'notices' ? 'civic' : panelTab === 'leaders' ? 'profile' : 'complaints')}
              style={{ color: 'var(--accent-primary)' }}
              className="text-xs font-semibold inline-flex items-center gap-1 cursor-pointer hover:underline"
            >
              <span>{t('home.view_all')}</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </SpotlightCard>
      </section>

      {/* Compact Footer */}
      <footer
        style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }}
        className="pt-3 border-t flex flex-wrap items-center justify-between gap-2 text-xs px-1"
      >
        <div className="flex items-center gap-2">
          <span className="inline-block w-3 h-3 rounded-full tricolor-bar" aria-hidden="true" />
          <span className="font-semibold" style={{ color: 'var(--text)' }}>{t('app.name')}</span>
          <span>· {weatherRegion}</span>
        </div>
        <div className="flex items-center gap-3">
          <button type="button" onClick={() => onNavigate('complaints')} className="hover:underline cursor-pointer">
            {t('nav.complaints')}
          </button>
          <button type="button" onClick={() => onNavigate('water')} className="hover:underline cursor-pointer">
            {t('nav.water')}
          </button>
          <button type="button" onClick={() => onNavigate('civic')} className="hover:underline cursor-pointer">
            {t('nav.civic')}
          </button>
        </div>
      </footer>
    </div>
  );
};
