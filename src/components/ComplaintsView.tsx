import React, { useCallback, useEffect, useState } from 'react';
import {
  Camera,
  CheckCircle2,
  Clock,
  Languages,
  MapPin,
  RotateCcw,
  Search,
  Star,
  ThumbsUp,
  X,
} from 'lucide-react';
import { apiFetch, connectChannelWebSocket } from '../lib/api';
import type { Category, Complaint, User, Ward } from '../lib/types';
import { useI18n } from '../i18n';
import { CountUpNumber, EmptyState, SkeletonList } from './ui/GameUI';
import { playChime } from '../lib/sound';

interface ComplaintsViewProps {
  user: User | null;
  categories: Category[];
  wards: Ward[];
  selectedTicketId: string | null;
  onSelectTicket: (id: string | null) => void;
  onNotify: (msg: string) => void;
  onRequireAuth: () => void;
}

interface ComplaintDetailPayload {
  complaint: Complaint & { department_name?: string };
  events: Array<{ id: string; event_type: string; message_key: string; details_json: string; created_at: string }>;
  media: Array<{ id: string; media_type: string; data_url: string; transcript?: string | null }>;
  proof?: {
    id: string;
    photo_data_url: string;
    distance_meters: number;
    captured_at: string;
    ai_advisory_verdict: string;
  } | null;
  rating?: { stars: number; comment: string } | null;
}

const PRIORITY_DOT: Record<string, string> = {
  critical: 'bg-[var(--status-danger)]',
  high: 'bg-[var(--status-warning)]',
  medium: 'bg-[var(--status-info)]',
  low: 'bg-[var(--status-success)]',
};

export const ComplaintsView: React.FC<ComplaintsViewProps> = ({
  user,
  categories,
  wards,
  selectedTicketId,
  onSelectTicket,
  onNotify,
  onRequireAuth,
}) => {
  const { t, lang, formatNumber, formatDate } = useI18n();
  const [items, setItems] = useState<Complaint[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [loading, setLoading] = useState(false);

  const [search, setSearch] = useState('');
  const [sort, setSort] = useState('priority');
  const [categoryId, setCategoryId] = useState('all');
  const [wardId, setWardId] = useState('all');
  const [status, setStatus] = useState('all');
  const [departmentId, setDepartmentId] = useState('all');
  const [areaFilter, setAreaFilter] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [citizenScope, setCitizenScope] = useState<'mine' | 'community'>('mine');
  const [departments, setDepartments] = useState<Array<{ id: string; name_en: string }>>([]);
  const [summary, setSummary] = useState({ total: 0, open: 0, inProgress: 0, resolved: 0, completedToday: 0, slaBreaches: 0 });
  const [byWard, setByWard] = useState<Array<{ ward_id: string; ward_name: string; count: number }>>([]);

  const [translated, setTranslated] = useState<Record<string, { title: string; description: string }>>({});
  const [detail, setDetail] = useState<ComplaintDetailPayload | null>(null);
  const [stars, setStars] = useState(5);
  const [verifyComment, setVerifyComment] = useState('');
  const [proofPhotoUrl, setProofPhotoUrl] = useState('');
  const [workReport, setWorkReport] = useState('');
  const [finishingTask, setFinishingTask] = useState(false);
  const [myGamif, setMyGamif] = useState<{ points: number; current_streak: number } | null>(null);

  const isWorker = user?.role === 'worker';
  const isAdminOrOfficer = Boolean(user && ['dept_officer', 'admin', 'super_admin'].includes(user.role));
  const isCitizen = user?.role === 'citizen';

  useEffect(() => {
    apiFetch<{ departments: Array<{ id: string; name_en: string }> }>('/complaints/meta')
      .then((r) => setDepartments(r.departments || []))
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!user) {
      setMyGamif(null);
      return;
    }
    apiFetch<{ points?: number; streak?: { current_streak: number } }>('/gamification/me')
      .then((r) => setMyGamif({ points: r.points ?? 0, current_streak: r.streak?.current_streak ?? 0 }))
      .catch(() => {});
  }, [user]);

  const loadFeed = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({
        sort,
        page: String(page),
        limit: '10',
        categoryId,
        wardId,
        status,
      });
      if (isCitizen && citizenScope === 'mine') params.set('mine', 'true');
      if (isWorker) params.set('assignedToMe', 'true');
      if (isAdminOrOfficer) {
        if (departmentId !== 'all') params.set('departmentId', departmentId);
        if (areaFilter.trim()) params.set('area', areaFilter.trim());
        if (dateFrom) params.set('dateFrom', dateFrom);
        if (dateTo) params.set('dateTo', dateTo);
      }
      if (search.trim()) params.set('search', search.trim());
      const res = await apiFetch<{
        items: Complaint[];
        total: number;
        totalPages: number;
        summary?: typeof summary;
        byWard?: typeof byWard;
      }>(`/complaints?${params.toString()}`);
      setItems(res.items);
      setTotal(res.total);
      setTotalPages(res.totalPages);
      if (res.summary) setSummary(res.summary);
      if (res.byWard) setByWard(res.byWard);
    } catch (e) {
      onNotify(e instanceof Error ? e.message : t('common.error_generic'));
    } finally {
      setLoading(false);
    }
  }, [sort, page, categoryId, wardId, status, search, isCitizen, citizenScope, isWorker, isAdminOrOfficer, departmentId, areaFilter, dateFrom, dateTo, onNotify, t]);

  useEffect(() => {
    loadFeed();
  }, [loadFeed]);

  const loadDetail = useCallback(async (id: string) => {
    try {
      const res = await apiFetch<ComplaintDetailPayload>(`/complaints/${id}`);
      setDetail(res);
    } catch {
      setDetail(null);
    }
  }, []);

  useEffect(() => {
    if (!selectedTicketId) {
      setDetail(null);
      return;
    }
    loadDetail(selectedTicketId);
    if (!user) return;
    const disconnect = connectChannelWebSocket('ticket', selectedTicketId, () => {
      loadDetail(selectedTicketId);
      loadFeed();
    });
    return disconnect;
  }, [selectedTicketId, loadDetail, loadFeed, user]);

  const handleSupport = async (c: Complaint) => {
    if (!user) {
      onRequireAuth();
      return;
    }
    try {
      const res = await apiFetch<{ supporters_count: number; priority_score: number; priority_band: Complaint['priority_band'] }>(
        `/complaints/${c.id}/support`,
        { method: 'POST' }
      );
      setItems((prev) =>
        prev.map((row) =>
          row.id === c.id
            ? {
                ...row,
                userSupported: true,
                supporters_count: res.supporters_count,
                priority_score: res.priority_score,
                priority_band: res.priority_band,
              }
            : row
        )
      );
    } catch (e) {
      onNotify(e instanceof Error ? e.message : t('common.error_generic'));
    }
  };

  const handleTranslate = async (c: Complaint) => {
    try {
      const res = await apiFetch<{ title: string; description: string }>(`/complaints/${c.id}/translate`, {
        method: 'POST',
        body: JSON.stringify({ targetLang: lang }),
      });
      setTranslated((prev) => ({ ...prev, [c.id]: res }));
    } catch (e) {
      onNotify(e instanceof Error ? e.message : t('common.error_generic'));
    }
  };

  const handleWorkerFinish = async () => {
    if (!detail || !user) return;
    if (!proofPhotoUrl) {
      onNotify('Please capture or upload an after-photo first');
      return;
    }
    setFinishingTask(true);
    try {
      await apiFetch('/operations/worker/proof', {
        method: 'POST',
        body: JSON.stringify({
          complaintId: detail.complaint.id,
          photoDataUrl: proofPhotoUrl,
          lat: detail.complaint.lat,
          lng: detail.complaint.lng,
          capturedAt: new Date().toISOString(),
          deviceInfo: workReport.trim() || 'Field Mobile App',
        }),
      });
      playChime();
      onNotify('Work finished — sent for citizen confirmation');
      setProofPhotoUrl('');
      setWorkReport('');
      await loadDetail(detail.complaint.id);
      await loadFeed();
    } catch (e) {
      onNotify(e instanceof Error ? e.message : t('common.error_generic'));
    } finally {
      setFinishingTask(false);
    }
  };

  const handleVerifyClosure = async (confirmed: boolean) => {
    if (!detail) return;
    if (!user) {
      onRequireAuth();
      return;
    }
    try {
      await apiFetch('/operations/citizen/verify', {
        method: 'POST',
        body: JSON.stringify({
          complaintId: detail.complaint.id,
          confirmed,
          stars,
          comment: verifyComment,
        }),
      });
      if (confirmed) playChime();
      onNotify(confirmed ? t('status.resolved') : t('status.reopened'));
      setVerifyComment('');
      await loadDetail(detail.complaint.id);
      await loadFeed();
    } catch (e) {
      onNotify(e instanceof Error ? e.message : t('common.error_generic'));
    }
  };

  return (
    <div className="space-y-4 pb-6">
      {/* Role-Specific KPI Dashboard Header */}
      {user && (
        <div className="surface-card p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-display text-lg font-bold uppercase tracking-wide" style={{ color: 'var(--ns-role-accent)' }}>
              {isCitizen ? 'My Complaints & Missions' : isWorker ? 'Assigned Field Tasks' : 'Municipal Complaints & Ward Overview'}
            </h2>
            {isCitizen && (
              <div className="inline-flex rounded-xl border-2 border-[var(--ns-border-solid)] bg-[var(--ns-bg-elevated)] p-0.5 text-xs">
                {(['mine', 'community'] as const).map((sc) => (
                  <button
                    key={sc}
                    type="button"
                    onClick={() => {
                      setPage(1);
                      setCitizenScope(sc);
                    }}
                    style={
                      citizenScope === sc
                        ? { backgroundColor: 'var(--ns-role-accent)', color: 'var(--ns-role-accent-text)' }
                        : undefined
                    }
                    className="min-h-9 px-3 rounded-lg font-bold cursor-pointer"
                  >
                    {sc === 'mine' ? 'My Complaints' : 'Nearby (+1)'}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-center">
            <div style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-2)' }} className="rounded-lg border p-2.5">
              <div className="text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>
                {isWorker ? 'Assigned' : 'Total'}
              </div>
              <div className="text-xl font-semibold tabular-nums">
                <CountUpNumber value={summary.total} />
              </div>
            </div>
            <div style={{ borderColor: 'var(--warning)', backgroundColor: 'var(--surface)' }} className="rounded-lg border p-2.5">
              <div className="text-[11px] font-medium" style={{ color: 'var(--warning)' }}>
                {isWorker ? 'Due soon' : 'Open'}
              </div>
              <div className="text-xl font-semibold tabular-nums" style={{ color: 'var(--warning)' }}>
                <CountUpNumber value={summary.open} />
              </div>
            </div>
            <div style={{ borderColor: 'var(--accent)', backgroundColor: 'var(--surface)' }} className="rounded-lg border p-2.5">
              <div className="text-[11px] font-medium" style={{ color: 'var(--accent)' }}>In progress</div>
              <div className="text-xl font-semibold tabular-nums" style={{ color: 'var(--accent)' }}>
                <CountUpNumber value={summary.inProgress} />
              </div>
            </div>
            <div style={{ borderColor: 'var(--success)', backgroundColor: 'var(--surface)' }} className="rounded-lg border p-2.5">
              <div className="text-[11px] font-medium" style={{ color: 'var(--success)' }}>
                {isWorker ? 'Completed' : 'Resolved'}
              </div>
              <div className="text-xl font-semibold tabular-nums" style={{ color: 'var(--success)' }}>
                <CountUpNumber value={isWorker ? summary.completedToday : summary.resolved} />
              </div>
            </div>
            <div style={{ borderColor: 'var(--warning)', backgroundColor: 'var(--surface)' }} className="rounded-lg border p-2.5 col-span-2 sm:col-span-1">
              <div className="text-[11px] font-medium" style={{ color: 'var(--warning)' }}>
                {isWorker ? 'Points' : 'SLA breaches'}
              </div>
              <div className="text-xl font-semibold tabular-nums" style={{ color: 'var(--warning)' }}>
                <CountUpNumber value={isWorker && myGamif ? myGamif.points : summary.slaBreaches} />
              </div>
            </div>
          </div>

          {isCitizen && myGamif && (
            <div className="pt-2 border-t-2 border-[var(--ns-border-solid)] flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="flex items-center gap-3">
                <span className="font-display font-bold text-sm" style={{ color: 'var(--ns-role-accent)' }}>
                  Lv.{Math.floor(myGamif.points / 100) + 1}
                </span>
                <div className="w-28 h-2.5 rounded-full bg-[var(--ns-bg-elevated)] border border-[var(--ns-border-solid)] overflow-hidden">
                  <div
                    className="h-full"
                    style={{ width: `${Math.min(100, myGamif.points % 100)}%`, backgroundColor: 'var(--ns-role-accent)' }}
                  />
                </div>
                <span className="font-display font-bold">{formatNumber(myGamif.points)} XP</span>
              </div>
              <span className="font-bold text-[var(--status-warning)]">Streak: {formatNumber(myGamif.current_streak)}d</span>
            </div>
          )}

          {isAdminOrOfficer && byWard.length > 0 && (
            <div className="pt-2 border-t-2 border-[var(--ns-border-solid)] flex flex-wrap gap-2">
              {byWard.slice(0, 6).map((wb) => (
                <span
                  key={wb.ward_id}
                  style={{ backgroundColor: 'var(--ns-bg-elevated)', borderColor: 'var(--ns-border-solid)' }}
                  className="px-2.5 py-1 rounded-lg border text-xs font-bold"
                >
                  {wb.ward_name}: <strong className="font-display">{wb.count}</strong>
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Header & Filter Bar */}
      <div className="surface-card rounded-2xl p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="text-lg font-bold tracking-tight">{t('complaints.title')}</h1>
          <span className="text-xs font-mono-tabular text-[var(--text-muted)]">
            {formatNumber(total)}
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5">
          <label className="relative lg:col-span-2 block">
            <Search className="w-4 h-4 text-[var(--text-muted)] absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => {
                setPage(1);
                setSearch(e.target.value);
              }}
              placeholder={t('complaints.search_placeholder')}
              className="w-full min-h-10 pl-9 pr-3 rounded-xl border border-[var(--border-subtle)] dark:border-[var(--surface-1)]/10 bg-[var(--surface-2)] dark:bg-[var(--surface-2)] text-sm"
            />
          </label>

          <select
            value={categoryId}
            onChange={(e) => {
              setPage(1);
              setCategoryId(e.target.value);
            }}
            className="min-h-10 px-3 rounded-xl border border-[var(--border-subtle)] dark:border-[var(--surface-1)]/10 bg-[var(--surface-2)] dark:bg-[var(--surface-2)] text-sm"
          >
            <option value="all">{t('complaints.filter_all_cat')}</option>
            {categories.map((cat) => (
              <option key={cat.id} value={cat.id}>
                {t(cat.name_key)}
              </option>
            ))}
          </select>

          <select
            value={wardId}
            onChange={(e) => {
              setPage(1);
              setWardId(e.target.value);
            }}
            className="min-h-10 px-3 rounded-xl border border-[var(--border-subtle)] dark:border-[var(--surface-1)]/10 bg-[var(--surface-2)] dark:bg-[var(--surface-2)] text-sm"
          >
            <option value="all">{t('complaints.filter_all_ward')}</option>
            {wards.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>

          <div className="flex gap-2">
            <select
              value={status}
              onChange={(e) => {
                setPage(1);
                setStatus(e.target.value);
              }}
              className="w-1/2 min-h-10 px-2.5 rounded-xl border border-[var(--border-subtle)] dark:border-[var(--surface-1)]/10 bg-[var(--surface-2)] dark:bg-[var(--surface-2)] text-sm"
            >
              <option value="all">{t('complaints.filter_all_status')}</option>
              {['submitted', 'assigned', 'in_progress', 'citizen_verification', 'resolved', 'reopened', 'escalated'].map(
                (st) => (
                  <option key={st} value={st}>
                    {t(`status.${st}`)}
                  </option>
                )
              )}
            </select>
            <select
              value={sort}
              onChange={(e) => setSort(e.target.value)}
              className="w-1/2 min-h-10 px-2.5 rounded-xl border border-[var(--border-subtle)] dark:border-[var(--surface-1)]/10 bg-[var(--surface-2)] dark:bg-[var(--surface-2)] text-sm"
            >
              <option value="priority">{t('complaints.sort_priority')}</option>
              <option value="supporters">{t('complaints.sort_supporters')}</option>
              <option value="newest">{t('complaints.sort_newest')}</option>
              <option value="oldest">{t('complaints.sort_oldest')}</option>
            </select>
          </div>
        </div>

        {isAdminOrOfficer && (
          <div className="grid grid-cols-1 sm:grid-cols-4 gap-2 pt-1">
            <select
              value={departmentId}
              onChange={(e) => {
                setPage(1);
                setDepartmentId(e.target.value);
              }}
              aria-label="Department"
              className="min-h-10 px-3 rounded-xl border border-[var(--border-subtle)] dark:border-[var(--surface-1)]/10 bg-[var(--surface-2)] dark:bg-[var(--surface-2)] text-xs"
            >
              <option value="all">All Departments</option>
              {departments.map((d) => (
                <option key={d.id} value={d.id}>{d.name_en}</option>
              ))}
            </select>
            <input
              type="text"
              value={areaFilter}
              onChange={(e) => {
                setPage(1);
                setAreaFilter(e.target.value);
              }}
              placeholder="Filter City / Area..."
              className="min-h-10 px-3 rounded-xl border border-[var(--border-subtle)] dark:border-[var(--surface-1)]/10 bg-[var(--surface-2)] dark:bg-[var(--surface-2)] text-xs"
            />
            <input
              type="date"
              value={dateFrom}
              onChange={(e) => {
                setPage(1);
                setDateFrom(e.target.value);
              }}
              aria-label="From Date"
              className="min-h-10 px-3 rounded-xl border border-[var(--border-subtle)] dark:border-[var(--surface-1)]/10 bg-[var(--surface-2)] dark:bg-[var(--surface-2)] text-xs"
            />
            <input
              type="date"
              value={dateTo}
              onChange={(e) => {
                setPage(1);
                setDateTo(e.target.value);
              }}
              aria-label="To Date"
              className="min-h-10 px-3 rounded-xl border border-[var(--border-subtle)] dark:border-[var(--surface-1)]/10 bg-[var(--surface-2)] dark:bg-[var(--surface-2)] text-xs"
            />
          </div>
        )}
      </div>

      {/* Feed Cards */}
      {loading ? (
        <SkeletonList rows={4} />
      ) : items.length === 0 ? (
        <EmptyState title={t('complaints.empty')} />
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
          {items.map((c) => {
            const tr = translated[c.id];
            const displayTitle = tr?.title || c.title;
            const displayDesc = tr?.description || c.description;
            return (
              <article
                key={c.id}
                className="surface-card surface-interactive rounded-2xl p-4 flex flex-col justify-between gap-3"
              >
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2 text-xs text-[var(--text-muted)]">
                    <div className="flex items-center gap-2 min-w-0 truncate">
                      <span className={`w-2 h-2 rounded-full shrink-0 ${PRIORITY_DOT[c.priority_band] || 'bg-[var(--status-info)]'}`} />
                      <span className="font-mono-tabular font-semibold text-[var(--text-primary)]">
                        {c.ticket_id}
                      </span>
                      <span>·</span>
                      <span className="truncate">{c.ward_name}</span>
                    </div>
                    <span className="font-mono-tabular font-bold text-[var(--text-secondary)] shrink-0">
                      {formatNumber(c.priority_score)}
                    </span>
                  </div>

                  <h3 className="font-bold text-base leading-snug">{displayTitle}</h3>
                  <p className="text-sm text-[var(--text-secondary)] line-clamp-2">{displayDesc}</p>

                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--text-muted)]">
                    <span>{c.category_key ? t(c.category_key) : c.category_name}</span>
                    <span>·</span>
                    <span className="font-semibold text-[var(--status-info)]">{t(`status.${c.status}`)}</span>
                    <span>·</span>
                    <span className="inline-flex items-center gap-1">
                      <MapPin className="w-3 h-3" />
                      {c.address}
                    </span>
                  </div>
                </div>

                <div className="pt-2 border-t border-[var(--border-subtle)] dark:border-[var(--surface-1)]/[0.06] flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    {isWorker && c.status === 'assigned' && (
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            await apiFetch('/operations/worker/status', {
                              method: 'POST',
                              body: JSON.stringify({ complaintId: c.id, status: 'in_progress' }),
                            });
                            onNotify(t('status.in_progress'));
                            await loadFeed();
                          } catch (err) {
                            onNotify(err instanceof Error ? err.message : t('common.error_generic'));
                          }
                        }}
                        className="min-h-10 px-3 rounded-xl bg-[var(--status-warning)] text-[var(--text-primary)] text-xs font-semibold cursor-pointer"
                      >
                        Accept / Start
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => handleSupport(c)}
                      disabled={Boolean(c.userSupported)}
                      className="min-h-10 px-3 rounded-xl border border-[var(--border-subtle)] dark:border-[var(--surface-1)]/10 bg-[var(--surface-2)] dark:bg-[var(--surface-2)] hover:bg-[var(--status-info-bg)] dark:hover:bg-sky-950/40 disabled:opacity-65 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <ThumbsUp className="w-3.5 h-3.5 text-[var(--status-info)]" />
                      <span>{c.userSupported ? t('complaints.supported_btn') : t('complaints.support_btn')}</span>
                      <span className="tabular-nums">({formatNumber(c.supporters_count)})</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleTranslate(c)}
                      className="min-h-10 px-2.5 rounded-xl border border-[var(--border-subtle)] dark:border-[var(--surface-1)]/10 hover:bg-[var(--surface-2)] dark:hover:bg-[var(--surface-2)] text-xs font-medium inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Languages className="w-3.5 h-3.5" />
                      {t('complaints.translate_btn')}
                    </button>
                  </div>

                  <button
                    type="button"
                    onClick={() => onSelectTicket(c.id)}
                    className="min-h-10 px-3 rounded-xl bg-[var(--accent-primary)] hover:bg-[var(--accent-hover)] text-white text-xs font-semibold cursor-pointer"
                  >
                    {c.status === 'citizen_verification' ? t('complaints.verify_btn') : t('complaints.track_btn')}
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Pagination */}
      {totalPages > 1 && (
        <div className="flex items-center justify-center gap-3 pt-2">
          <button
            type="button"
            disabled={page <= 1}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
            className="min-h-10 px-4 rounded-xl border border-[var(--border-subtle)] text-xs font-semibold disabled:opacity-40 cursor-pointer"
          >
            {t('complaints.prev')}
          </button>
          <span className="text-xs font-mono-tabular">
            {page} / {totalPages}
          </span>
          <button
            type="button"
            disabled={page >= totalPages}
            onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            className="min-h-10 px-4 rounded-xl border border-[var(--border-subtle)] text-xs font-semibold disabled:opacity-40 cursor-pointer"
          >
            {t('complaints.next')}
          </button>
        </div>
      )}

      {/* Ticket Detail & Timeline Modal */}
      {selectedTicketId && detail && (
        <div className="fixed inset-0 z-50 bg-[var(--bg-canvas)]/60 backdrop-blur-sm flex items-center justify-center p-3 sm:p-5">
          <div className="w-full max-w-2xl max-h-[90dvh] rounded-2xl border border-[var(--border-subtle)] bg-[var(--surface-1)] flex flex-col overflow-hidden shadow-2xl">
            <div className="px-5 py-4 border-b border-[var(--border-subtle)] flex items-center justify-between gap-3">
              <div>
                <div className="text-xs font-mono-tabular font-bold text-[var(--status-info)]">
                  {detail.complaint.ticket_id} · {t(`status.${detail.complaint.status}`)}
                </div>
                <h2 className="text-base sm:text-lg font-bold">{detail.complaint.title}</h2>
              </div>
              <button
                type="button"
                onClick={() => onSelectTicket(null)}
                className="min-w-10 min-h-10 rounded-xl border border-[var(--border-subtle)] flex items-center justify-center cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="panel-scroll p-5 space-y-4">
              <p className="text-sm text-[var(--text-secondary)]">{detail.complaint.description}</p>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                <div className="rounded-xl bg-[var(--surface-2)] p-3 space-y-1">
                  <div className="text-[var(--text-muted)] flex items-center gap-1">
                    <Clock className="w-3.5 h-3.5" />
                    {t('track.sla_due')}
                  </div>
                  <div className="font-semibold font-mono-tabular">{formatDate(detail.complaint.sla_due_at)}</div>
                </div>
                <div className="rounded-xl bg-[var(--surface-2)] p-3 space-y-1">
                  <div className="text-[var(--text-muted)]">{t('track.worker')}</div>
                  <div className="font-semibold">
                    {detail.complaint.worker_name || '—'} {detail.complaint.worker_phone ? `· ${detail.complaint.worker_phone}` : ''}
                  </div>
                </div>
              </div>

              {detail.complaint.delay_reason && (
                <div className="rounded-xl bg-[var(--status-warning-bg)] border border-[var(--status-warning)]/50 p-3 text-xs">
                  <span className="font-semibold">{t('track.delay_reason')}: </span>
                  {detail.complaint.delay_reason}
                </div>
              )}

              {detail.proof && (
                <div className="rounded-xl border border-[var(--border-subtle)] p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between text-xs font-semibold">
                    <span className="inline-flex items-center gap-1.5">
                      <Camera className="w-4 h-4 text-[var(--accent-primary)]" />
                      {t('track.proof_title')}
                    </span>
                    <span className="font-mono-tabular text-[var(--accent-primary)]">
                      {detail.proof.distance_meters}m
                    </span>
                  </div>
                  <img
                    src={detail.proof.photo_data_url}
                    alt={t('track.proof_title')}
                    className="w-full max-h-56 object-cover rounded-xl border border-[var(--border-subtle)]"
                  />
                  <div className="text-xs text-[var(--text-muted)]">{detail.proof.ai_advisory_verdict}</div>
                </div>
              )}

              {/* Worker After-Photo Proof & Finish Panel */}
              {isWorker &&
                ['submitted', 'assigned', 'in_progress', 'reopened', 'escalated'].includes(detail.complaint.status) && (
                  <div
                    style={{ borderColor: 'var(--accent)', backgroundColor: 'var(--surface-2)' }}
                    className="rounded-xl border p-4 space-y-3"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-semibold" style={{ color: 'var(--text)' }}>
                        Complete task &amp; upload proof
                      </span>
                      <span className="text-xs font-semibold tabular-nums" style={{ color: 'var(--warning)' }}>
                        SLA: {Math.max(0, Math.round((new Date(detail.complaint.sla_due_at).getTime() - Date.now()) / 3600000))}h left
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        type="file"
                        accept="image/*"
                        capture="environment"
                        onChange={(e) => {
                          const f = e.target.files?.[0];
                          if (!f) return;
                          const reader = new FileReader();
                          reader.onload = () => {
                            if (typeof reader.result === 'string') setProofPhotoUrl(reader.result);
                          };
                          reader.readAsDataURL(f);
                        }}
                        className="text-xs max-w-full"
                      />
                      {!proofPhotoUrl && (
                        <button
                          type="button"
                          onClick={() =>
                            setProofPhotoUrl(
                              'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mNk+M9Qz0AEYBxVSF+FAAhKDveksOjmAAAAAElFTkSuQmCC'
                            )
                          }
                          style={{ borderColor: 'var(--border)', color: 'var(--text)' }}
                          className="min-h-8 px-2.5 rounded-lg border text-[11px] font-semibold cursor-pointer"
                        >
                          Demo camera snap
                        </button>
                      )}
                    </div>
                    {proofPhotoUrl && (
                      <img src={proofPhotoUrl} alt="After proof preview" className="h-24 w-36 object-cover rounded-lg border border-[var(--border)]" />
                    )}
                    <input
                      type="text"
                      value={workReport}
                      onChange={(e) => setWorkReport(e.target.value)}
                      placeholder="Work report: what was done and material used"
                      style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface)', color: 'var(--text)' }}
                      className="w-full min-h-10 px-3 rounded-lg border text-sm"
                    />
                    <button
                      type="button"
                      disabled={finishingTask}
                      onClick={handleWorkerFinish}
                      style={{ backgroundColor: 'var(--success)', color: 'var(--text-on-accent)' }}
                      className="w-full btn-game text-sm"
                    >
                      <CheckCircle2 className="w-4 h-4" />
                      {finishingTask ? t('common.loading') : 'Finish'}
                    </button>
                  </div>
                )}

              {/* Citizen Verification Action */}
              {detail.complaint.status === 'citizen_verification' && (
                <div className="rounded-xl border border-[var(--accent-primary)] bg-[var(--accent-soft)]/70 p-4 space-y-3">
                  <div className="text-sm font-bold">{t('complaints.verify_btn')}</div>
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-medium">{t('track.rate_label')}:</span>
                    {[1, 2, 3, 4, 5].map((s) => (
                      <button
                        key={s}
                        type="button"
                        onClick={() => setStars(s)}
                        className="p-1 cursor-pointer"
                      >
                        <Star className={`w-5 h-5 ${s <= stars ? 'fill-amber-400 text-amber-400' : 'text-slate-300'}`} />
                      </button>
                    ))}
                  </div>
                  <input
                    type="text"
                    value={verifyComment}
                    onChange={(e) => setVerifyComment(e.target.value)}
                    placeholder={t('wizard.issue_desc')}
                    className="w-full min-h-10 px-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] text-sm"
                  />
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => handleVerifyClosure(true)}
                      className="min-h-10 px-4 rounded-xl bg-[var(--status-success)] hover:bg-[var(--status-success)] text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <CheckCircle2 className="w-4 h-4" />
                      {t('track.confirm_yes')}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleVerifyClosure(false)}
                      className="min-h-10 px-4 rounded-xl bg-[var(--status-danger)] hover:bg-[var(--status-danger)] text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <RotateCcw className="w-4 h-4" />
                      {t('track.confirm_no')}
                    </button>
                  </div>
                </div>
              )}

              {/* Timeline Events */}
              <div className="space-y-2">
                <h3 className="text-xs font-bold uppercase tracking-wider text-[var(--text-muted)]">{t('track.timeline')}</h3>
                <div className="space-y-2">
                  {detail.events.map((ev) => (
                    <div
                      key={ev.id}
                      className="flex items-center justify-between text-xs border-b border-[var(--border-subtle)] pb-2"
                    >
                      <span className="font-semibold capitalize">{ev.event_type.replace(/_/g, ' ')}</span>
                      <span className="font-mono-tabular text-[var(--text-muted)]">{formatDate(ev.created_at)}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
