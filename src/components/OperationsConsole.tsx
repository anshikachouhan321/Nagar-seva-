import React, { useCallback, useEffect, useState } from 'react';
import {
  Camera,
  CheckCircle2,
  GitMerge,
  Mail,
  MessageSquare,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Upload,
  UserCheck,
  Wrench,
  XCircle,
} from 'lucide-react';
import { apiFetch } from '../lib/api';
import type { AppConfigEntry, Complaint, User, UserRole } from '../lib/types';
import { useI18n } from '../i18n';

interface OperationsConsoleProps {
  user: User | null;
  onRequireAuth: () => void;
  onNotify: (msg: string) => void;
}

export const OperationsConsole: React.FC<OperationsConsoleProps> = ({ user, onRequireAuth, onNotify }) => {
  const { t, formatDate, formatNumber } = useI18n();
  const [subTab, setSubTab] = useState<'worker' | 'officer' | 'admin' | 'policy'>(
    user?.role === 'worker'
      ? 'worker'
      : user?.role === 'dept_officer'
        ? 'officer'
        : user?.role === 'super_admin'
          ? 'admin'
          : 'admin'
  );

  // Worker state
  const [workerTasks, setWorkerTasks] = useState<Complaint[]>([]);
  const [workerStats, setWorkerStats] = useState<{ solvedCount: number; avgRating: number; points: number; titleKey: string } | null>(null);
  const [selectedTask, setSelectedTask] = useState<Complaint | null>(null);
  const [proofPhoto, setProofPhoto] = useState('/src/assets/images/civic_skyline_banner_1797506912612.jpg');
  const [proofLat, setProofLat] = useState<number>(22.7196);
  const [proofLng, setProofLng] = useState<number>(75.8577);

  // Officer state
  const [officerQueue, setOfficerQueue] = useState<Complaint[]>([]);
  const [workersList, setWorkersList] = useState<Array<{ id: string; full_name: string }>>([]);
  const [mergeMaster, setMergeMaster] = useState('');
  const [mergeDup, setMergeDup] = useState('');

  // Admin & Policy state
  const [kycQueue, setKycQueue] = useState<Array<Record<string, unknown>>>([]);
  const [kycRejectReason, setKycRejectReason] = useState('');
  const [kycDocPreview, setKycDocPreview] = useState<{ maskedId: string; docMimeType: string | null; documentDataUrl: string } | null>(null);
  const [adminUsers, setAdminUsers] = useState<Array<Record<string, unknown>>>([]);
  const [auditLogs, setAuditLogs] = useState<Array<Record<string, unknown>>>([]);
  const [configDraft, setConfigDraft] = useState<Record<string, string>>({});
  const [roleTargetUserId, setRoleTargetUserId] = useState('');
  const [roleTargetRole, setRoleTargetRole] = useState<UserRole>('worker');
  const [analytics, setAnalytics] = useState<{
    slaSummary?: { total: number; breached: number; citizen_confirmed: number; unconfirmed_auto: number };
    workerPerf?: Array<{ id: string; full_name: string; solved: number; reopened: number; avg_rating: number }>;
  } | null>(null);
  const [tankersList, setTankersList] = useState<Array<{ id: string; registration_no: string; driver_name: string; capacity_litres: number; status: string }>>([]);
  const [newTankerReg, setNewTankerReg] = useState('');
  const [newTankerDriver, setNewTankerDriver] = useState('');
  const [newTankerPhone, setNewTankerPhone] = useState('');
  const [dispatchLogs, setDispatchLogs] = useState<{
    emails: Array<{
      id: string;
      recipient_email: string;
      subject: string;
      ai_brief?: string | null;
      ai_provider?: string;
      status: string;
      related_ticket_id?: string | null;
      created_at: string;
    }>;
    sms: Array<{ id: string; phone: string; body: string; status: string; created_at: string }>;
    hasLiveGmail: boolean;
    hasLiveGemini: boolean;
  } | null>(null);
  const [testingDispatch, setTestingDispatch] = useState(false);
  const [jobsList, setJobsList] = useState<string[]>([]);
  const [jobRuns, setJobRuns] = useState<Array<{ id: string; job_name: string; status: string; items_processed: number; started_at: string }>>([]);

  const isApprovedStaff = Boolean(user && user.account_state === 'approved' && user.role !== 'citizen');
  const canOfficer = Boolean(isApprovedStaff && ['dept_officer', 'admin', 'super_admin'].includes(user!.role));
  const canAdmin = Boolean(isApprovedStaff && ['admin', 'super_admin'].includes(user!.role));
  const isSuperAdmin = Boolean(isApprovedStaff && user!.role === 'super_admin');

  useEffect(() => {
    if (!user) return;
    if (user.role === 'worker') setSubTab('worker');
    else if (user.role === 'dept_officer' && (subTab === 'policy' || subTab === 'admin')) setSubTab('officer');
    else if (user.role !== 'super_admin' && subTab === 'policy') setSubTab('admin');
  }, [user, subTab]);

  const loadData = useCallback(async () => {
    if (!user || !isApprovedStaff) return;
    if (['worker', 'dept_officer', 'admin', 'super_admin'].includes(user.role)) {
      apiFetch<{ tasks: Complaint[]; stats: typeof workerStats }>('/operations/worker/dashboard')
        .then((r) => {
          setWorkerTasks(r.tasks);
          setWorkerStats(r.stats);
          if (r.tasks.length && !selectedTask) {
            setSelectedTask(r.tasks[0]);
            setProofLat(r.tasks[0].lat);
            setProofLng(r.tasks[0].lng);
          }
        })
        .catch(() => {});
    }
    if (['dept_officer', 'admin', 'super_admin'].includes(user.role)) {
      apiFetch<{ complaints: Complaint[]; workers: Array<{ id: string; full_name: string }> }>('/operations/officer/queue')
        .then((r) => {
          setOfficerQueue(r.complaints);
          setWorkersList(r.workers);
          if (r.complaints.length >= 2) {
            setMergeMaster(r.complaints[0].id);
            setMergeDup(r.complaints[1].id);
          }
        })
        .catch(() => {});
      apiFetch<{
        kycQueue: Array<Record<string, unknown>>;
        users: Array<Record<string, unknown>>;
        auditLogs: Array<Record<string, unknown>>;
        config?: AppConfigEntry[];
      }>('/admin/overview')
        .then((r) => {
          setKycQueue(r.kycQueue);
          setAdminUsers(r.users);
          setAuditLogs(r.auditLogs);
          if (!roleTargetUserId && r.users.length) {
            setRoleTargetUserId(String(r.users[0].id));
          }
          if (r.config) {
            const map: Record<string, string> = {};
            r.config.forEach((c) => {
              map[c.key] = c.value;
            });
            setConfigDraft(map);
          }
        })
        .catch(() => {});
      apiFetch<typeof analytics>('/admin/analytics').then(setAnalytics).catch(() => {});
      apiFetch<{ tankers: typeof tankersList }>('/admin/tankers').then((r) => setTankersList(r.tankers || [])).catch(() => {});
      if (['admin', 'super_admin'].includes(user.role)) {
        apiFetch<{ jobs: string[]; runs: typeof jobRuns }>('/admin/jobs')
          .then((r) => {
            setJobsList(r.jobs || []);
            setJobRuns(r.runs || []);
          })
          .catch(() => {});
      }
    }
    apiFetch<NonNullable<typeof dispatchLogs>>('/notifications/dispatch-logs')
      .then(setDispatchLogs)
      .catch(() => {});
  }, [user, isApprovedStaff, selectedTask, roleTargetUserId]);

  const handleTestDispatch = async () => {
    setTestingDispatch(true);
    try {
      await apiFetch('/notifications/test-dispatch', { method: 'POST', body: JSON.stringify({}) });
      const fresh = await apiFetch<NonNullable<typeof dispatchLogs>>('/notifications/dispatch-logs');
      setDispatchLogs(fresh);
      onNotify('AI-drafted Gmail + Mobile SMS notification dispatched!');
    } catch (e) {
      onNotify(e instanceof Error ? e.message : t('common.error_generic'));
    } finally {
      setTestingDispatch(false);
    }
  };

  useEffect(() => {
    loadData();
  }, [loadData]);

  if (!user || user.role === 'citizen' || user.account_state !== 'approved') {
    return (
      <div className="max-w-xl mx-auto surface-card p-6 text-center space-y-3">
        <Wrench className="w-8 h-8 text-[var(--accent-primary)] mx-auto" />
        <h2 className="text-base font-bold">{t('nav.ops')}</h2>
        <p className="text-sm text-[var(--text-muted)]">
          {user?.account_state === 'pending_verification'
            ? t('auth.kyc_pending_banner')
            : `${t('auth.worker')} / ${t('auth.admin')}`}
        </p>
        <button
          type="button"
          onClick={onRequireAuth}
          className="min-h-11 px-5 rounded-xl bg-[var(--accent-primary)] text-white text-sm font-semibold cursor-pointer"
        >
          {user?.account_state === 'pending_verification' ? t('auth.kyc_submit_btn') : t('auth.quick_demo')}
        </button>
      </div>
    );
  }

  const handleUploadProof = async () => {
    if (!selectedTask) return;
    try {
      const res = await apiFetch<{ distanceMeters: number }>('/operations/worker/proof', {
        method: 'POST',
        body: JSON.stringify({
          complaintId: selectedTask.id,
          photoDataUrl: proofPhoto,
          lat: proofLat,
          lng: proofLng,
          capturedAt: new Date().toISOString(),
        }),
      });
      onNotify(`${t('status.citizen_verification')} (${res.distanceMeters}m)`);
      await loadData();
    } catch (e) {
      onNotify(e instanceof Error ? e.message : t('common.error_generic'));
    }
  };

  const handlePhotoSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => setProofPhoto(String(reader.result));
    reader.readAsDataURL(file);
  };

  const handleReassign = async (complaintId: string, workerId: string) => {
    try {
      await apiFetch('/operations/officer/assign', {
        method: 'POST',
        body: JSON.stringify({ complaintId, workerId }),
      });
      onNotify(t('ops.reassign'));
      await loadData();
    } catch (e) {
      onNotify(e instanceof Error ? e.message : t('common.error_generic'));
    }
  };

  const handleFlagFake = async (complaintId: string) => {
    try {
      await apiFetch('/admin/fake-complaint', {
        method: 'POST',
        body: JSON.stringify({ complaintId, reason: 'Field inspection verified invalid/spam report' }),
      });
      onNotify(t('ops.flag_fake'));
      await loadData();
    } catch (e) {
      onNotify(e instanceof Error ? e.message : t('common.error_generic'));
    }
  };

  const handleKycDecision = async (kycId: string, decision: 'approved' | 'rejected') => {
    try {
      const reason = decision === 'rejected' ? kycRejectReason.trim() || 'Document unclear or mismatched' : undefined;
      await apiFetch('/admin/kyc-decide', {
        method: 'POST',
        body: JSON.stringify({ kycId, decision, reason }),
      });
      onNotify(decision);
      if (decision === 'rejected') setKycRejectReason('');
      await loadData();
    } catch (e) {
      onNotify(e instanceof Error ? e.message : t('common.error_generic'));
    }
  };

  const handleViewKycDoc = async (kycId: string) => {
    try {
      const res = await apiFetch<{ maskedId: string; docMimeType: string | null; documentDataUrl: string }>(
        `/admin/kyc/${kycId}/document`
      );
      setKycDocPreview(res);
    } catch (e) {
      onNotify(e instanceof Error ? e.message : t('common.error_generic'));
    }
  };

  const handleUserState = async (userId: string, state: 'approved' | 'suspended') => {
    try {
      await apiFetch('/admin/user-state', {
        method: 'POST',
        body: JSON.stringify({ userId, state }),
      });
      onNotify(state);
      await loadData();
    } catch (e) {
      onNotify(e instanceof Error ? e.message : t('common.error_generic'));
    }
  };

  const handleAssignRole = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!roleTargetUserId) return;
    try {
      await apiFetch('/admin/user-role', {
        method: 'PATCH',
        body: JSON.stringify({ userId: roleTargetUserId, role: roleTargetRole }),
      });
      onNotify(`${t('ops.role_assign')}: ${roleTargetRole}`);
      await loadData();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : t('common.error_generic'));
    }
  };

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/admin/config', {
        method: 'PATCH',
        body: JSON.stringify({ updates: configDraft }),
      });
      onNotify(t('common.save'));
      await loadData();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : t('common.error_generic'));
    }
  };

  const availableTabs = (
    [
      { id: 'worker' as const, key: 'ops.tab_worker', icon: Wrench, visible: true },
      { id: 'officer' as const, key: 'ops.tab_officer', icon: UserCheck, visible: canOfficer },
      { id: 'admin' as const, key: 'ops.tab_admin', icon: ShieldCheck, visible: canOfficer },
      { id: 'policy' as const, key: 'ops.tab_policy', icon: SlidersHorizontal, visible: isSuperAdmin },
    ]
  ).filter((tab) => tab.visible);

  return (
    <div className="space-y-4 pb-6">
      <div className="surface-card p-4 flex flex-wrap gap-2">
        {availableTabs.map((tab) => {
          const Icon = tab.icon;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setSubTab(tab.id)}
              className={`min-h-10 px-4 rounded-xl text-xs font-semibold flex items-center gap-2 border cursor-pointer transition-colors ${
                subTab === tab.id
                  ? 'bg-[var(--accent-primary)] text-white border-[var(--accent-primary)]'
                  : 'bg-[var(--surface-2)] dark:bg-[var(--surface-2)] border-[var(--border-subtle)] dark:border-[var(--surface-1)]/10'
              }`}
            >
              <Icon className="w-4 h-4" />
              {t(tab.key)}
            </button>
          );
        })}
      </div>

      {/* AI Smart Dispatch: Worker Gmail + Registered Mobile SMS */}
      <div className="theme-card p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-[var(--accent-primary)]" />
            <div>
              <div className="text-sm font-bold text-[var(--text-primary)]">
                AI Smart Dispatch · Worker Gmail &amp; Registered Mobile SMS
              </div>
              <div className="text-[11px] text-[var(--text-muted)]">
                Auto-triggers on ticket assignment &amp; status updates
              </div>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-[var(--accent-soft)] text-[var(--accent-primary)]">
              {dispatchLogs?.hasLiveGemini ? 'Gemini AI Live' : 'AI Smart Triage'}
            </span>
            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-[var(--status-info-bg)] text-[var(--status-info)]">
              {dispatchLogs?.hasLiveGmail ? 'Gmail SMTP Live' : 'Gmail Sandbox'}
            </span>
            <button
              type="button"
              disabled={testingDispatch}
              onClick={handleTestDispatch}
              className="min-h-8 px-3 rounded-lg bg-[var(--accent-primary)] text-[var(--text-on-accent)] text-xs font-semibold cursor-pointer disabled:opacity-60"
            >
              {testingDispatch ? 'Sending...' : 'Send AI Gmail + SMS Test'}
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 text-xs">
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-2)] p-3 space-y-2 max-h-52 overflow-y-auto panel-scroll">
            <div className="flex items-center gap-1.5 font-bold text-[var(--text-primary)]">
              <Mail className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
              <span>Worker Gmail Notifications ({dispatchLogs?.emails?.length || 0})</span>
            </div>
            {(dispatchLogs?.emails || []).slice(0, 4).map((em) => (
              <div key={em.id} className="rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-1)] p-2.5 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold truncate text-[var(--text-primary)]">{em.recipient_email}</span>
                  <span className="px-1.5 py-0.5 rounded text-[10px] font-bold uppercase bg-[var(--status-success-bg)] text-[var(--status-success)]">
                    {em.status}
                  </span>
                </div>
                <div className="font-medium text-[var(--text-secondary)] truncate">{em.subject}</div>
                {em.ai_brief && (
                  <div className="text-[11px] text-[var(--text-muted)] whitespace-pre-line border-t border-[var(--border-subtle)] pt-1">
                    <span className="inline-block mr-1.5 px-1.5 py-0.2 rounded text-[9px] font-bold uppercase bg-[var(--accent-soft)] text-[var(--accent-primary)]">
                      {em.ai_provider === 'gemini' ? 'Gemini AI Brief' : 'Smart Brief'}
                    </span>
                    {em.ai_brief}
                  </div>
                )}
              </div>
            ))}
            {(!dispatchLogs?.emails || dispatchLogs.emails.length === 0) && (
              <div className="text-[var(--text-muted)]">No worker Gmail dispatches yet — click Test above or assign a ticket.</div>
            )}
          </div>

          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-2)] p-3 space-y-2 max-h-52 overflow-y-auto panel-scroll">
            <div className="flex items-center gap-1.5 font-bold text-[var(--text-primary)]">
              <MessageSquare className="w-3.5 h-3.5 text-[var(--status-info)]" />
              <span>Registered Mobile SMS Log ({dispatchLogs?.sms?.length || 0})</span>
            </div>
            {(dispatchLogs?.sms || []).slice(0, 4).map((sm) => (
              <div key={sm.id} className="rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-1)] p-2.5 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono-tabular font-semibold text-[var(--text-primary)]">{sm.phone}</span>
                  <span className="px-1.5 py-0.5 rounded text-[10px] font-bold uppercase bg-[var(--status-info-bg)] text-[var(--status-info)]">
                    {sm.status}
                  </span>
                </div>
                <div className="text-[11px] text-[var(--text-secondary)]">{sm.body}</div>
              </div>
            ))}
            {(!dispatchLogs?.sms || dispatchLogs.sms.length === 0) && (
              <div className="text-[var(--text-muted)]">No SMS messages logged yet.</div>
            )}
          </div>
        </div>
      </div>

      {subTab === 'worker' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          <div className="lg:col-span-6 space-y-3">
            {workerStats && (
              <div className="surface-card p-4 space-y-2 border-l-4 border-l-[#FF9933] text-xs">
                <div className="flex items-center justify-between">
                  <div>
                    <div className="font-bold text-sm">{t(workerStats.titleKey)}</div>
                    <div className="text-[var(--text-muted)]">
                      Solved: {formatNumber(workerStats.solvedCount)} · Rating {workerStats.avgRating}★
                    </div>
                  </div>
                  <div className="font-mono-tabular font-bold text-lg text-[#138808]">
                    {formatNumber(workerStats.points)} pts
                  </div>
                </div>
                <div className="h-2 w-full rounded-full bg-[var(--surface-2)] overflow-hidden">
                  <div
                    className="h-full rounded-full tricolor-bar transition-all duration-300"
                    style={{ width: `${Math.min(100, Math.max(10, Math.round((workerStats.points % 500) / 5)))}%` }}
                  />
                </div>
              </div>
            )}

            {workerTasks.map((task) => (
              <div
                key={task.id}
                onClick={() => {
                  setSelectedTask(task);
                  setProofLat(task.lat);
                  setProofLng(task.lng);
                }}
                className={`rounded-2xl border p-4 cursor-pointer space-y-1 transition-colors ${
                  selectedTask?.id === task.id
                    ? 'border-[var(--accent-primary)] bg-[var(--accent-soft)]/40'
                    : 'border-[var(--border-subtle)] dark:border-[var(--surface-1)]/[0.08] bg-[var(--surface-1)] dark:bg-[#0f1624]'
                }`}
              >
                <div className="flex items-center justify-between text-xs">
                  <span className="font-mono-tabular font-bold">{task.ticket_id}</span>
                  <span className="text-[var(--status-warning)] font-mono-tabular">{formatDate(task.sla_due_at)}</span>
                </div>
                <div className="text-sm font-bold">{task.title}</div>
                <div className="text-xs text-[var(--text-muted)]">
                  {task.address} · {t(`status.${task.status}`)}
                </div>
              </div>
            ))}
          </div>

          <div className="lg:col-span-6 surface-card p-4 space-y-3">
            <h3 className="text-sm font-bold flex items-center gap-2">
              <Camera className="w-4 h-4 text-[var(--accent-primary)]" />
              {t('ops.capture_proof')}
            </h3>
            <p className="text-xs text-[var(--text-muted)]">{t('ops.within_radius')}</p>
            {selectedTask && (
              <div className="space-y-3">
                <div className="text-xs font-mono-tabular font-semibold">
                  Target: {selectedTask.ticket_id} ({selectedTask.lat.toFixed(4)}, {selectedTask.lng.toFixed(4)})
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <input
                    type="number"
                    step="0.0001"
                    value={proofLat}
                    onChange={(e) => setProofLat(Number(e.target.value))}
                    className="min-h-10 px-3 rounded-xl border border-[var(--border-subtle)] dark:border-[var(--surface-1)]/10 bg-[var(--surface-2)] dark:bg-[var(--surface-2)] text-xs font-mono-tabular"
                  />
                  <input
                    type="number"
                    step="0.0001"
                    value={proofLng}
                    onChange={(e) => setProofLng(Number(e.target.value))}
                    className="min-h-10 px-3 rounded-xl border border-[var(--border-subtle)] dark:border-[var(--surface-1)]/10 bg-[var(--surface-2)] dark:bg-[var(--surface-2)] text-xs font-mono-tabular"
                  />
                </div>
                <label className="min-h-10 px-3 rounded-xl border border-dashed border-[var(--border-strong)] dark:border-[var(--surface-1)]/15 inline-flex items-center gap-2 text-xs font-semibold cursor-pointer">
                  <Upload className="w-4 h-4" />
                  <span>{t('ops.capture_proof')}</span>
                  <input type="file" accept="image/*" capture="environment" onChange={handlePhotoSelect} className="hidden" />
                </label>
                <img src={proofPhoto} alt="" className="h-36 w-full object-cover rounded-xl border border-[var(--border-subtle)] dark:border-[var(--surface-1)]/10" />
                <button
                  type="button"
                  onClick={handleUploadProof}
                  className="w-full min-h-11 rounded-xl bg-[var(--accent-primary)] hover:bg-[var(--accent-primary)] text-white text-sm font-semibold cursor-pointer"
                >
                  {t('ops.capture_proof')}
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {subTab === 'officer' && canOfficer && (
        <div className="space-y-4">
          {officerQueue.length >= 2 && (
            <div className="surface-card p-4 flex flex-wrap items-center gap-2">
              <GitMerge className="w-4 h-4 text-[var(--status-info)]" />
              <select
                value={mergeMaster}
                onChange={(e) => setMergeMaster(e.target.value)}
                className="min-h-9 px-2.5 rounded-xl border border-[var(--border-subtle)] dark:border-[var(--surface-1)]/10 bg-[var(--surface-2)] dark:bg-[var(--surface-2)] text-xs"
              >
                {officerQueue.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.ticket_id}
                  </option>
                ))}
              </select>
              <select
                value={mergeDup}
                onChange={(e) => setMergeDup(e.target.value)}
                className="min-h-9 px-2.5 rounded-xl border border-[var(--border-subtle)] dark:border-[var(--surface-1)]/10 bg-[var(--surface-2)] dark:bg-[var(--surface-2)] text-xs"
              >
                {officerQueue.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.ticket_id}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={async () => {
                  try {
                    await apiFetch('/operations/officer/merge', {
                      method: 'POST',
                      body: JSON.stringify({ masterId: mergeMaster, duplicateId: mergeDup }),
                    });
                    onNotify(t('ops.merge_dup'));
                    loadData();
                  } catch (e) {
                    onNotify(e instanceof Error ? e.message : t('common.error_generic'));
                  }
                }}
                className="min-h-9 px-3 rounded-xl bg-[var(--accent-primary)] text-white text-xs font-semibold cursor-pointer"
              >
                {t('ops.merge_dup')}
              </button>
            </div>
          )}

          <div className="space-y-2.5">
            {officerQueue.map((c) => (
              <div
                key={c.id}
                className="surface-card p-4 flex flex-wrap items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <div className="text-xs font-mono-tabular font-bold">
                    {c.ticket_id} · {c.ward_name} · Score {c.priority_score}
                  </div>
                  <div className="text-sm font-bold truncate">{c.title}</div>
                  <div className="text-xs text-[var(--text-muted)]">{t(`status.${c.status}`)}</div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    defaultValue={c.assigned_worker_id || ''}
                    onChange={(e) => e.target.value && handleReassign(c.id, e.target.value)}
                    className="min-h-9 px-2.5 rounded-xl border border-[var(--border-subtle)] dark:border-[var(--surface-1)]/10 bg-[var(--surface-2)] dark:bg-[var(--surface-2)] text-xs"
                  >
                    <option value="">{t('ops.reassign')}</option>
                    {workersList.map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.full_name}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={() => handleFlagFake(c.id)}
                    className="min-h-9 px-3 rounded-xl bg-[var(--status-danger)] text-white text-xs font-semibold cursor-pointer"
                  >
                    {t('ops.flag_fake')}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {subTab === 'admin' && canOfficer && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          <div className="lg:col-span-6 surface-card p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-bold">KYC Queue ({kycQueue.length})</h3>
              {canAdmin && (
                <input
                  type="text"
                  value={kycRejectReason}
                  onChange={(e) => setKycRejectReason(e.target.value)}
                  placeholder={t('ops.kyc_reject_reason')}
                  className="min-h-8 px-2.5 rounded-lg border border-[var(--border-subtle)] dark:border-[var(--surface-1)]/10 bg-[var(--surface-2)] dark:bg-[var(--surface-2)] text-xs"
                />
              )}
            </div>
            {kycDocPreview && (
              <div className="rounded-xl border border-[var(--border-subtle)] dark:border-[var(--surface-1)]/10 p-2.5 space-y-2">
                <div className="flex items-center justify-between text-xs font-semibold">
                  <span>{kycDocPreview.maskedId}</span>
                  <button type="button" onClick={() => setKycDocPreview(null)} className="text-[var(--status-danger)] cursor-pointer">
                    {t('common.close')}
                  </button>
                </div>
                {kycDocPreview.docMimeType?.startsWith('image/') ? (
                  <img src={kycDocPreview.documentDataUrl} alt={kycDocPreview.maskedId} className="max-h-36 rounded-lg object-contain" />
                ) : (
                  <a href={kycDocPreview.documentDataUrl} download={`${kycDocPreview.maskedId}.pdf`} className="text-xs text-[var(--status-info)] underline">
                    {kycDocPreview.maskedId} ({kycDocPreview.docMimeType || 'doc'})
                  </a>
                )}
              </div>
            )}
            <div className="space-y-2 max-h-72 panel-scroll">
              {kycQueue.map((k) => (
                <div key={String(k.id)} className="rounded-xl border border-[var(--border-subtle)] dark:border-[var(--surface-1)]/[0.08] p-3 flex items-center justify-between gap-2 text-xs">
                  <div>
                    <div className="font-bold">
                      {String(k.full_name)} (@{String(k.username)}) · {String(k.role)}
                    </div>
                    <div className="font-mono-tabular text-[var(--text-muted)]">
                      {String(k.doc_type).toUpperCase()}: {String(k.masked_id)} · {String(k.status)}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {Number(k.has_document) === 1 && canAdmin && (
                      <button
                        type="button"
                        onClick={() => handleViewKycDoc(String(k.id))}
                        className="px-2 py-1.5 rounded-lg bg-[var(--surface-2)] dark:bg-[var(--surface-2)] text-[11px] font-semibold cursor-pointer"
                      >
                        {t('ops.kyc_view_doc')}
                      </button>
                    )}
                    {k.status === 'pending' && canAdmin && (
                      <>
                        <button
                          type="button"
                          onClick={() => handleKycDecision(String(k.id), 'approved')}
                          className="p-2 rounded-lg bg-[var(--status-success)] text-white cursor-pointer"
                          title={t('ops.kyc_approve')}
                        >
                          <CheckCircle2 className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleKycDecision(String(k.id), 'rejected')}
                          className="p-2 rounded-lg bg-[var(--status-danger)] text-white cursor-pointer"
                          title={t('ops.kyc_reject')}
                        >
                          <XCircle className="w-3.5 h-3.5" />
                        </button>
                      </>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="lg:col-span-6 surface-card p-4 space-y-3">
            <h3 className="text-sm font-bold">Users & Audit Logs</h3>
            <div className="space-y-1 max-h-48 pr-1.5 panel-scroll">
              {adminUsers.map((u) => (
                <div key={String(u.id)} className="flex items-center justify-between gap-2 text-xs border-b border-[var(--border-subtle)] dark:border-[var(--surface-1)]/[0.06] py-1.5">
                  <span className="truncate">
                    <strong>{String(u.full_name)}</strong> ({String(u.role)}) · {String(u.account_state)}
                  </span>
                  {canAdmin && (
                    u.account_state === 'suspended' ? (
                      <button
                        type="button"
                        onClick={() => handleUserState(String(u.id), 'approved')}
                        className="px-2 py-1 rounded bg-[var(--status-success)] text-white cursor-pointer"
                      >
                        {t('ops.restore')}
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => handleUserState(String(u.id), 'suspended')}
                        className="px-2 py-1 rounded bg-[var(--status-warning)] text-white cursor-pointer"
                      >
                        {t('ops.suspend')}
                      </button>
                    )
                  )}
                </div>
              ))}
            </div>
            <div className="text-xs font-bold text-[var(--text-muted)] pt-2">Audit Log</div>
            <div className="space-y-1 max-h-32 panel-scroll text-[11px] font-mono-tabular text-[var(--text-muted)]">
              {auditLogs.slice(0, 8).map((a) => (
                <div key={String(a.id)}>
                  {String(a.action)} · {String(a.entity_type)} · {formatDate(String(a.created_at))}
                </div>
              ))}
            </div>
          </div>

          {analytics?.slaSummary && (
            <div className="lg:col-span-6 surface-card p-4 space-y-2.5">
              <h3 className="text-sm font-bold">Analytics & Worker Performance</h3>
              <div className="grid grid-cols-4 gap-2 text-center text-xs">
                <div className="rounded-xl bg-[var(--surface-2)] dark:bg-[var(--surface-2)] p-2">
                  <div className="font-bold font-mono-tabular">{analytics.slaSummary.total}</div>
                  <div className="text-[11px] text-[var(--text-muted)]">Total</div>
                </div>
                <div className="rounded-xl bg-[var(--surface-2)] dark:bg-[var(--surface-2)] p-2">
                  <div className="font-bold font-mono-tabular text-[var(--status-warning)]">{analytics.slaSummary.breached}</div>
                  <div className="text-[11px] text-[var(--text-muted)]">Escalated</div>
                </div>
                <div className="rounded-xl bg-[var(--surface-2)] dark:bg-[var(--surface-2)] p-2">
                  <div className="font-bold font-mono-tabular text-[var(--status-success)]">{analytics.slaSummary.citizen_confirmed}</div>
                  <div className="text-[11px] text-[var(--text-muted)]">Verified</div>
                </div>
                <div className="rounded-xl bg-[var(--surface-2)] dark:bg-[var(--surface-2)] p-2">
                  <div className="font-bold font-mono-tabular">{analytics.slaSummary.unconfirmed_auto}</div>
                  <div className="text-[11px] text-[var(--text-muted)]">72h Auto</div>
                </div>
              </div>
              <div className="space-y-1 max-h-36 panel-scroll text-xs">
                {(analytics.workerPerf || []).map((w) => (
                  <div key={w.id} className="flex items-center justify-between py-1 border-b border-[var(--border-subtle)] dark:border-[var(--surface-1)]/[0.06]">
                    <span className="font-semibold">{w.full_name}</span>
                    <span className="font-mono-tabular text-[var(--text-muted)]">
                      {w.solved} solved · {w.reopened} reopened · {w.avg_rating}★
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {canOfficer && (
            <div className="lg:col-span-6 surface-card p-4 space-y-2.5">
              <h3 className="text-sm font-bold">Tanker Fleet Management ({tankersList.length})</h3>
              <div className="grid grid-cols-3 gap-2">
                <input
                  type="text"
                  value={newTankerReg}
                  onChange={(e) => setNewTankerReg(e.target.value)}
                  placeholder="MP-09-NS-..."
                  className="min-h-8 px-2.5 rounded-lg border border-[var(--border-subtle)] dark:border-[var(--surface-1)]/10 bg-[var(--surface-2)] dark:bg-[var(--surface-2)] text-xs"
                />
                <input
                  type="text"
                  value={newTankerDriver}
                  onChange={(e) => setNewTankerDriver(e.target.value)}
                  placeholder="Driver Name"
                  className="min-h-8 px-2.5 rounded-lg border border-[var(--border-subtle)] dark:border-[var(--surface-1)]/10 bg-[var(--surface-2)] dark:bg-[var(--surface-2)] text-xs"
                />
                <div className="flex gap-1">
                  <input
                    type="text"
                    value={newTankerPhone}
                    onChange={(e) => setNewTankerPhone(e.target.value)}
                    placeholder="+9198..."
                    className="flex-1 min-w-0 min-h-8 px-2 rounded-lg border border-[var(--border-subtle)] dark:border-[var(--surface-1)]/10 bg-[var(--surface-2)] dark:bg-[var(--surface-2)] text-xs"
                  />
                  <button
                    type="button"
                    onClick={async () => {
                      if (!newTankerReg || !newTankerDriver || !newTankerPhone) return;
                      await apiFetch('/admin/tankers', {
                        method: 'POST',
                        body: JSON.stringify({ registrationNo: newTankerReg, driverName: newTankerDriver, driverPhone: newTankerPhone }),
                      });
                      setNewTankerReg('');
                      setNewTankerDriver('');
                      setNewTankerPhone('');
                      await loadData();
                    }}
                    className="px-2.5 rounded-lg bg-[var(--accent-primary)] text-white text-xs font-semibold cursor-pointer"
                  >
                    +
                  </button>
                </div>
              </div>
              <div className="space-y-1 max-h-36 panel-scroll text-xs">
                {tankersList.map((tk) => (
                  <div key={tk.id} className="flex items-center justify-between py-1 border-b border-[var(--border-subtle)] dark:border-[var(--surface-1)]/[0.06]">
                    <span className="font-mono-tabular font-semibold">
                      {tk.registration_no} · {tk.driver_name} ({tk.capacity_litres}L)
                    </span>
                    <button
                      type="button"
                      onClick={async () => {
                        const next = tk.status === 'maintenance' ? 'available' : 'maintenance';
                        await apiFetch(`/admin/tankers/${tk.id}`, { method: 'PATCH', body: JSON.stringify({ status: next }) });
                        await loadData();
                      }}
                      className="px-2 py-0.5 rounded bg-[var(--surface-2)] dark:bg-[var(--surface-2)] text-[11px] font-semibold cursor-pointer"
                    >
                      {tk.status}
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {canAdmin && jobsList.length > 0 && (
            <div className="lg:col-span-12 surface-card p-4 space-y-2.5">
              <h3 className="text-sm font-bold">Scheduled Background Jobs ({jobsList.length})</h3>
              <div className="flex flex-wrap gap-1.5">
                {jobsList.map((j) => (
                  <button
                    key={j}
                    type="button"
                    onClick={async () => {
                      const res = await apiFetch<{ status: string; itemsProcessed: number }>(`/admin/jobs/${j}/run`, { method: 'POST' });
                      onNotify(`${j}: ${res.status} (${res.itemsProcessed})`);
                      await loadData();
                    }}
                    className="px-2.5 py-1.5 rounded-lg bg-[var(--surface-2)] dark:bg-[var(--surface-2)] hover:bg-[var(--status-info-bg)] dark:hover:bg-sky-950/30 text-[11px] font-mono-tabular font-semibold cursor-pointer"
                  >
                    Run {j}
                  </button>
                ))}
              </div>
              {jobRuns.length > 0 && (
                <div className="text-[11px] font-mono-tabular text-[var(--text-muted)] max-h-24 panel-scroll space-y-0.5">
                  {jobRuns.slice(0, 6).map((jr) => (
                    <div key={jr.id}>
                      {jr.job_name} · {jr.status} · items={jr.items_processed} · {formatDate(jr.started_at)}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {subTab === 'policy' && isSuperAdmin && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          <form onSubmit={handleAssignRole} className="lg:col-span-5 surface-card p-5 space-y-3">
            <h3 className="text-sm font-bold">{t('ops.role_assign')}</h3>
            <select
              value={roleTargetUserId}
              onChange={(e) => setRoleTargetUserId(e.target.value)}
              className="w-full min-h-10 px-3 rounded-xl border border-[var(--border-subtle)] dark:border-[var(--surface-1)]/10 bg-[var(--surface-2)] dark:bg-[var(--surface-2)] text-sm"
            >
              {adminUsers.map((u) => (
                <option key={String(u.id)} value={String(u.id)}>
                  {String(u.full_name)} (@{String(u.username)} · {String(u.role)})
                </option>
              ))}
            </select>
            <select
              value={roleTargetRole}
              onChange={(e) => setRoleTargetRole(e.target.value as UserRole)}
              className="w-full min-h-10 px-3 rounded-xl border border-[var(--border-subtle)] dark:border-[var(--surface-1)]/10 bg-[var(--surface-2)] dark:bg-[var(--surface-2)] text-sm"
            >
              <option value="citizen">citizen</option>
              <option value="worker">worker</option>
              <option value="dept_officer">dept_officer</option>
              <option value="admin">admin</option>
              <option value="super_admin">super_admin</option>
            </select>
            <button
              type="submit"
              className="w-full min-h-10 rounded-xl bg-[var(--accent-primary)] hover:bg-[var(--accent-hover)] text-white text-xs font-semibold cursor-pointer"
            >
              {t('common.save')}
            </button>
          </form>

          <form onSubmit={handleSaveConfig} className="lg:col-span-7 surface-card p-5 space-y-3">
            <h3 className="text-sm font-bold">{t('ops.system_policy')}</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {Object.entries(configDraft).map(([key, value]) => (
                <label key={key} className="space-y-1 text-xs">
                  <span className="font-mono-tabular text-[var(--text-muted)]">{key}</span>
                  <input
                    type="text"
                    value={value}
                    onChange={(e) => setConfigDraft((prev) => ({ ...prev, [key]: e.target.value }))}
                    className="w-full min-h-10 px-3 rounded-xl border border-[var(--border-subtle)] dark:border-[var(--surface-1)]/10 bg-[var(--surface-2)] dark:bg-[var(--surface-2)] text-sm font-mono-tabular"
                  />
                </label>
              ))}
            </div>
            <button
              type="submit"
              className="min-h-10 px-5 rounded-xl bg-[var(--accent-primary)] hover:bg-[var(--accent-primary)] text-white text-xs font-semibold cursor-pointer"
            >
              {t('common.save')}
            </button>
          </form>
        </div>
      )}
    </div>
  );
};

