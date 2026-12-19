import React, { useCallback, useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, Award, CheckSquare, ChevronDown, Crown, Download, Flame, KeyRound, Lock, Minus, MonitorSmartphone, Moon, Plus, Shield, ShieldCheck, Star, Sun, Trophy, UserCheck, Volume2, VolumeX, Wrench } from 'lucide-react';
import { apiFetch, logoutSession, setAuthToken } from '../lib/api';
import { isSoundEnabled, playLevelUp, playTap, setSoundEnabled } from '../lib/sound';
import type { AuthInfo, SessionItem, User } from '../lib/types';
import { useI18n } from '../i18n';
import { OperationsConsole } from './OperationsConsole';
import type { AppTab } from './HomeView';
import { CivicWheelMark, ConfettiBurst, CountUpNumber, LiveCivicAvatar, RankMedal, SnapchatCivicAvatar, TierBadge, type TierLevel } from './ui/GameUI';

function getTierFromPoints(pts: number): TierLevel {
  if (pts >= 1000) return 'diamond';
  if (pts >= 500) return 'gold';
  if (pts >= 200) return 'silver';
  return 'bronze';
}

function getMonthResetCountdown(): string {
  const now = new Date();
  const end = new Date(now.getFullYear(), now.getMonth() + 1, 1, 0, 0, 0);
  const diffMs = Math.max(0, end.getTime() - now.getTime());
  const days = Math.floor(diffMs / 86400000);
  const hours = Math.floor((diffMs % 86400000) / 3600000);
  return `${days}d ${hours}h`;
}

interface SavedAccount {
  id: string;
  username: string;
  full_name: string;
  role: User['role'];
  token: string;
}

const SAVED_ACCOUNTS_KEY = 'nagarseva_saved_accounts';

function readSavedAccounts(): SavedAccount[] {
  try {
    const raw = localStorage.getItem(SAVED_ACCOUNTS_KEY);
    return raw ? (JSON.parse(raw) as SavedAccount[]) : [];
  } catch {
    return [];
  }
}

function upsertSavedAccount(acc: SavedAccount): SavedAccount[] {
  const existing = readSavedAccounts().filter((a) => a.id !== acc.id);
  const next = [acc, ...existing].slice(0, 6);
  try {
    localStorage.setItem(SAVED_ACCOUNTS_KEY, JSON.stringify(next));
  } catch {
    // ignore
  }
  return next;
}

interface ProfileAndGamificationViewProps {
  user: User | null;
  authInfo?: AuthInfo | null;
  onUserChange: (u: User | null, auth?: AuthInfo | null) => void;
  onSignOut?: () => void;
  dark?: boolean;
  onToggleDark?: () => void;
  isInstallable?: boolean;
  onInstall?: () => void;
  onNavigate?: (tab: AppTab) => void;
  onNotify: (msg: string) => void;
  onAuthPortalChange?: (portal: 'citizen' | 'worker' | 'admin') => void;
  initialSubTab?: 'profile' | 'leaderboard' | 'auth' | 'ops';
}

export const ProfileAndGamificationView: React.FC<ProfileAndGamificationViewProps> = ({
  user,
  authInfo,
  onUserChange,
  onSignOut,
  dark = false,
  onToggleDark,
  isInstallable = false,
  onInstall,
  onNavigate,
  onNotify,
  onAuthPortalChange,
  initialSubTab = 'auth',
}) => {
  const { t, formatDate, formatNumber } = useI18n();
  const [subTab, setSubTab] = useState<'profile' | 'leaderboard' | 'auth' | 'ops'>(user ? 'profile' : (initialSubTab === 'ops' ? 'auth' : initialSubTab));
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [savedAccounts, setSavedAccounts] = useState<SavedAccount[]>(() => readSavedAccounts());

  // Auth states
  const [authPortal, setAuthPortal] = useState<'citizen' | 'worker' | 'admin'>('citizen');
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login');
  const [loginId, setLoginId] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [phone, setPhone] = useState('+919826011001');
  const [otpCode, setOtpCode] = useState('');
  const [devOtpHint, setDevOtpHint] = useState('');
  const [regName, setRegName] = useState('');
  const [regUsername, setRegUsername] = useState('');
  const [usernameStatus, setUsernameStatus] = useState<'idle' | 'available' | 'taken'>('idle');
  const [regPhone, setRegPhone] = useState('');
  const [regPassword, setRegPassword] = useState('');
  const [regIdNum, setRegIdNum] = useState('123456789012');
  const [regDeptId, setRegDeptId] = useState('');
  const [regEmpId, setRegEmpId] = useState('');
  const [regKycMode, setRegKycMode] = useState<'manual' | 'digilocker'>('manual');
  const [regDocDataUrl, setRegDocDataUrl] = useState<string | undefined>(undefined);
  const [departments, setDepartments] = useState<Array<{ id: string; name_en: string }>>([]);
  const [kycQuickId, setKycQuickId] = useState('123456789012');
  const [kycQuickMode, setKycQuickMode] = useState<'manual' | 'digilocker'>('manual');
  const [kycQuickDocUrl, setKycQuickDocUrl] = useState<string | undefined>(undefined);
  const [kycQuickConsent, setKycQuickConsent] = useState(true);
  const [resetOpen, setResetOpen] = useState(false);
  const [resetId, setResetId] = useState('');
  const [resetCode, setResetCode] = useState('');
  const [resetPassword, setResetPassword] = useState('');
  const [resetHint, setResetHint] = useState('');
  const [googlePickerOpen, setGooglePickerOpen] = useState(false);
  const [googleEmail, setGoogleEmail] = useState('aarav@gmail.com');
  const [googleName, setGoogleName] = useState('Aarav Sharma');

  // Gamification & sessions states
  const [gamification, setGamification] = useState<{
    points: number;
    streak?: { current_streak: number };
    badges: Array<{ id: string; code: string; name_key: string; earned: number }>;
    ledger: Array<{ id: string; delta: number; reason_key: string; created_at: string }>;
    strikes: Array<{ id: string; reason: string; points_deducted: number }>;
  } | null>(null);
  const [sessions, setSessions] = useState<SessionItem[]>([]);
  const [leaderType, setLeaderType] = useState<'citizen' | 'worker' | 'team'>('citizen');
  const [leaderPeriod, setLeaderPeriod] = useState<'monthly' | 'all_time'>('monthly');
  const [confettiActive, setConfettiActive] = useState(false);
  const [soundOn, setSoundOn] = useState<boolean>(() => isSoundEnabled());
  const [publicStats, setPublicStats] = useState<{ totals: { total: number; resolved: number }; slaCompliancePct: number } | null>(null);

  useEffect(() => {
    apiFetch<{ totals: { total: number; resolved: number }; slaCompliancePct: number }>('/civic/stats/public')
      .then(setPublicStats)
      .catch(() => {});
  }, []);
  const [leaderboard, setLeaderboard] = useState<
    Array<{ id: string; username: string; full_name: string; points: number; rank: number; monthlyTitleKey: string | null }>
  >([]);
  const [bioInput, setBioInput] = useState(user?.bio || '');

  const loadLeaderboard = useCallback(async () => {
    try {
      const r = await apiFetch<{ leaderboard: typeof leaderboard }>(
        `/gamification/leaderboard?type=${leaderType}&period=${leaderPeriod}`
      );
      setLeaderboard(r.leaderboard);
    } catch {
      // ignore
    }
  }, [leaderType, leaderPeriod]);

  const loadSessions = useCallback(async () => {
    if (!user) {
      setSessions([]);
      return;
    }
    try {
      const r = await apiFetch<{ sessions: SessionItem[] }>('/auth/sessions');
      setSessions(r.sessions || []);
    } catch {
      setSessions([]);
    }
  }, [user]);

  useEffect(() => {
    apiFetch<{ departments: Array<{ id: string; name_en: string }> }>('/complaints/meta')
      .then((r) => {
        setDepartments(r.departments || []);
        if (r.departments?.length && !regDeptId) {
          setRegDeptId(r.departments[0].id);
        }
      })
      .catch(() => {});
  }, [regDeptId]);

  useEffect(() => {
    const clean = regUsername.trim().toLowerCase().replace(/^@/, '');
    if (clean.length < 3) {
      setUsernameStatus('idle');
      return;
    }
    const timer = setTimeout(() => {
      apiFetch<{ available: boolean }>(`/auth/username-check?username=${encodeURIComponent(clean)}`)
        .then((r) => setUsernameStatus(r.available ? 'available' : 'taken'))
        .catch(() => setUsernameStatus('idle'));
    }, 250);
    return () => clearTimeout(timer);
  }, [regUsername]);

  useEffect(() => {
    loadLeaderboard();
  }, [loadLeaderboard]);

  useEffect(() => {
    if (!user) {
      setGamification(null);
      setSessions([]);
      return;
    }
    setSubTab((prev) => (prev === 'auth' ? 'profile' : prev));
    setBioInput(user.bio || '');
    apiFetch<typeof gamification>('/gamification/me')
      .then((g) => {
        setGamification(g);
        if (g) {
          const lvl = Math.floor(g.points / 100) + 1;
          try {
            const key = `ns_last_lvl_${user.id}`;
            const prev = Number(localStorage.getItem(key) || '0');
            if (prev > 0 && lvl > prev) {
              playLevelUp();
              setConfettiActive(true);
              setTimeout(() => setConfettiActive(false), 1600);
            }
            localStorage.setItem(key, String(lvl));
          } catch {
            // ignore
          }
        }
      })
      .catch(() => {});
    loadSessions();
  }, [user, loadSessions]);

  const completeAuthSuccess = (token: string, nextUser: User, nextAuth?: AuthInfo | null) => {
    setAuthToken(token);
    setSavedAccounts(upsertSavedAccount({ id: nextUser.id, username: nextUser.username, full_name: nextUser.full_name, role: nextUser.role, token }));
    onUserChange(nextUser, nextAuth ?? null);
    setSubTab('profile');
    onNotify(`${nextUser.full_name} (@${nextUser.username})`);
    onNavigate?.('home');
  };

  const handleSwitchAccount = async (acc: SavedAccount) => {
    try {
      setAuthToken(acc.token);
      const res = await apiFetch<{ user: User; auth?: AuthInfo }>('/auth/me');
      setSavedAccounts(upsertSavedAccount({ ...acc, full_name: res.user.full_name, role: res.user.role }));
      onUserChange(res.user, res.auth ?? null);
      setSwitcherOpen(false);
      setSubTab('profile');
      onNotify(`@${res.user.username}`);
    } catch (e) {
      onNotify(e instanceof Error ? e.message : t('common.error_generic'));
    }
  };

  const handleDemoSwitch = async (username: string) => {
    const existing = savedAccounts.find((a) => a.username === username);
    if (existing) {
      await handleSwitchAccount(existing);
      return;
    }
    try {
      const res = await apiFetch<{ token: string; user: User; auth?: AuthInfo }>('/auth/demo-login', {
        method: 'POST',
        body: JSON.stringify({ username }),
      });
      setAuthToken(res.token);
      setSavedAccounts(
        upsertSavedAccount({
          id: res.user.id,
          username: res.user.username,
          full_name: res.user.full_name,
          role: res.user.role,
          token: res.token,
        })
      );
      onUserChange(res.user, res.auth ?? null);
      setSwitcherOpen(false);
      setSubTab('profile');
      onNotify(`@${res.user.username}`);
    } catch (e) {
      onNotify(e instanceof Error ? e.message : t('common.error_generic'));
    }
  };

  const handlePasswordLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!loginId.trim() || !loginPassword) return;
    try {
      const res = await apiFetch<{ token: string; user: User; auth?: AuthInfo }>('/auth/login', {
        method: 'POST',
        body: JSON.stringify({ identifier: loginId.trim(), password: loginPassword, portal: authPortal }),
      });
      setLoginPassword('');
      completeAuthSuccess(res.token, res.user, res.auth);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : t('common.error_generic'));
    }
  };

  const handleRequestOtp = async () => {
    try {
      const res = await apiFetch<{ devOtpHint?: string; maskedPhone: string }>('/auth/otp/request', {
        method: 'POST',
        body: JSON.stringify({ phone }),
      });
      if (res.devOtpHint) {
        setDevOtpHint(res.devOtpHint);
        setOtpCode(res.devOtpHint);
      }
      onNotify(`OTP -> ${res.maskedPhone}`);
    } catch (e) {
      onNotify(e instanceof Error ? e.message : t('common.error_generic'));
    }
  };

  const handleVerifyOtp = async () => {
    try {
      const res = await apiFetch<{ token?: string; user?: User; auth?: AuthInfo; needsRegistration?: boolean }>('/auth/otp/verify', {
        method: 'POST',
        body: JSON.stringify({ phone, code: otpCode, portal: authPortal }),
      });
      if (res.token && res.user) {
        completeAuthSuccess(res.token, res.user, res.auth);
      } else if (res.needsRegistration) {
        setRegPhone(phone);
        onNotify(t('auth.register'));
      }
    } catch (e) {
      onNotify(e instanceof Error ? e.message : t('common.error_generic'));
    }
  };

  const readDocFile = (file: File | undefined, onLoaded: (url: string) => void) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') onLoaded(reader.result);
    };
    reader.readAsDataURL(file);
  };

  const handleRequestPasswordReset = async () => {
    if (!resetId.trim()) return;
    try {
      const res = await apiFetch<{ maskedPhone?: string; devOtpHint?: string }>('/auth/password-reset/request', {
        method: 'POST',
        body: JSON.stringify({ identifier: resetId.trim() }),
      });
      if (res.devOtpHint) {
        setResetHint(res.devOtpHint);
        setResetCode(res.devOtpHint);
      }
      onNotify(res.maskedPhone ? `OTP -> ${res.maskedPhone}` : t('common.save'));
    } catch (e) {
      onNotify(e instanceof Error ? e.message : t('common.error_generic'));
    }
  };

  const handleConfirmPasswordReset = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/auth/password-reset/confirm', {
        method: 'POST',
        body: JSON.stringify({ identifier: resetId.trim(), code: resetCode.trim(), newPassword: resetPassword }),
      });
      setResetOpen(false);
      setResetCode('');
      setResetPassword('');
      onNotify(t('auth.reset_password_btn'));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : t('common.error_generic'));
    }
  };

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await apiFetch<{ token: string; user: User; auth?: AuthInfo; kyc: { maskedId: string } }>('/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          fullName: regName,
          username: regUsername,
          phone: regPhone,
          password: regPassword || undefined,
          role: authPortal === 'worker' ? 'worker' : 'citizen',
          departmentId: authPortal === 'worker' ? regDeptId : undefined,
          employeeId: authPortal === 'worker' ? regEmpId : undefined,
          dpdpConsent: true,
          rawIdNumber: regIdNum,
          kycMode: regKycMode,
          documentDataUrl: regDocDataUrl,
        }),
      });
      completeAuthSuccess(res.token, res.user, res.auth);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : t('common.error_generic'));
    }
  };

  const handleQuickKyc = async () => {
    try {
      const res = await apiFetch<{ kyc: { maskedId: string; status: string } }>('/kyc/submit', {
        method: 'POST',
        body: JSON.stringify({
          docType: 'aadhaar',
          rawIdNumber: kycQuickId,
          mode: kycQuickMode,
          documentDataUrl: kycQuickDocUrl,
          dpdpConsent: kycQuickConsent,
        }),
      });
      const me = await apiFetch<{ user: User; auth: AuthInfo }>('/auth/me');
      onUserChange(me.user, me.auth);
      onNotify(`KYC ${res.kyc.status}: ${res.kyc.maskedId}`);
    } catch (e) {
      onNotify(e instanceof Error ? e.message : t('common.error_generic'));
    }
  };

  const handleRevokeSession = async (session: SessionItem) => {
    try {
      if (session.isCurrent) {
        await logoutSession();
        onUserChange(null, null);
        setSubTab('auth');
        onNotify(t('topbar.signout'));
        return;
      }
      await apiFetch(`/auth/sessions/${session.id}`, { method: 'DELETE' });
      await loadSessions();
      onNotify(t('auth.revoke_session'));
    } catch (e) {
      onNotify(e instanceof Error ? e.message : t('common.error_generic'));
    }
  };

  const handleLogoutAll = async () => {
    try {
      await apiFetch('/auth/logout-all', { method: 'POST' });
      setAuthToken(null);
      onUserChange(null, null);
      setSubTab('auth');
      onNotify(t('auth.logout_all'));
    } catch (e) {
      onNotify(e instanceof Error ? e.message : t('common.error_generic'));
    }
  };

  const effectiveLevel = authInfo?.authLevel ?? 0;
  const isStaff = Boolean(user && user.role !== 'citizen');
  const isDemoMode = import.meta.env.VITE_DEMO_MODE === 'true' || import.meta.env.DEV;

  return (
    <div className="space-y-4 pb-6">
      {/* Instagram-style Account Header (Avatar, @username, Title, Badges & Numbers) */}
      <div className="surface-card p-4 flex flex-wrap items-center justify-between gap-3">
        {user ? (
          <div className="flex items-center gap-3.5 min-w-0">
            <SnapchatCivicAvatar name={user.full_name} role={user.role} size={64} />
            <div className="min-w-0 space-y-1">
              <div className="flex items-center gap-2 flex-wrap">
                {isDemoMode ? (
                  <button
                    type="button"
                    onClick={() => setSwitcherOpen(true)}
                    className="font-display text-lg font-bold inline-flex items-center gap-1 cursor-pointer hover:underline"
                  >
                    <span>@{user.username}</span>
                    <ChevronDown className="w-4 h-4" />
                  </button>
                ) : (
                  <span className="font-display text-lg font-bold">@{user.username}</span>
                )}
                <TierBadge tier={getTierFromPoints(gamification?.points ?? 0)} compact />
              </div>
              <div className="flex items-center gap-3 text-xs font-bold" style={{ color: 'var(--ns-text-muted)' }}>
                <span>{formatNumber(gamification?.points ?? 0)} XP</span>
                <span>·</span>
                <span>{formatNumber((gamification?.badges || []).filter((b) => b.earned).length)} Badges</span>
                <span>·</span>
                <span>{formatNumber(gamification?.streak?.current_streak ?? 0)}d Streak</span>
              </div>
            </div>
          </div>
        ) : (
          <div className="font-display text-lg font-bold px-1">{t('topbar.signin')}</div>
        )}

        <div className="flex items-center gap-2.5">
          <div className="flex items-center gap-1.5">
            <span className="text-xs font-medium" style={{ color: 'var(--text-muted)' }}>
              {soundOn ? t('profile.sound_on') : t('profile.sound_off')}
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={soundOn}
              aria-label={soundOn ? t('profile.sound_on') : t('profile.sound_off')}
              data-checked={soundOn ? 'true' : 'false'}
              onClick={() => {
                const next = !soundOn;
                setSoundEnabled(next);
                setSoundOn(next);
                if (next) playTap();
              }}
              className="ns-switch"
            >
              <span className="ns-switch-thumb" />
            </button>
          </div>
          {isInstallable && onInstall && (
            <button
              type="button"
              onClick={onInstall}
              className="min-h-11 px-3 rounded-xl bg-[var(--accent-soft)] text-[var(--accent-primary)] border border-teal-200 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Download className="w-4 h-4" />
              <span>{t('topbar.install')}</span>
            </button>
          )}
          {onToggleDark && (
            <button
              type="button"
              onClick={onToggleDark}
              aria-label={dark ? t('topbar.theme_light') : t('topbar.theme_dark')}
              className="min-w-11 min-h-11 rounded-xl border border-[var(--border-subtle)] dark:border-[var(--surface-1)]/10 bg-[var(--surface-2)] dark:bg-[var(--surface-2)] flex items-center justify-center cursor-pointer"
            >
              {dark ? <Sun className="w-4 h-4 text-amber-400" /> : <Moon className="w-4 h-4 text-[var(--text-secondary)]" />}
            </button>
          )}
          {user && onSignOut && (
            <button
              type="button"
              onClick={onSignOut}
              className="min-h-11 px-3 rounded-xl border border-[var(--border-subtle)] dark:border-[var(--surface-1)]/10 text-xs font-semibold cursor-pointer"
            >
              {t('topbar.signout')}
            </button>
          )}
        </div>
      </div>

      <div className={`surface-card p-3 grid ${isStaff && isDemoMode ? 'grid-cols-2 lg:grid-cols-4' : 'grid-cols-3'} gap-2`}>
        {(
          [
            { id: 'profile', key: 'profile.tab_profile', icon: Award },
            { id: 'leaderboard', key: 'profile.tab_leaderboard', icon: Trophy },
            { id: 'auth', key: 'profile.tab_auth', icon: UserCheck },
            ...(isStaff && isDemoMode ? [{ id: 'ops', key: 'nav.ops', icon: Wrench }] : []),
          ] as const
        ).map((tab) => {
          const Icon = tab.icon;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setSubTab(tab.id as 'profile' | 'leaderboard' | 'auth' | 'ops')}
              style={
                subTab === tab.id
                  ? { backgroundColor: 'var(--accent)', color: 'var(--accent-contrast)' }
                  : { backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text)' }
              }
              className={`min-h-10 px-3 rounded-lg text-xs font-bold flex items-center justify-center gap-2 cursor-pointer transition-colors ${
                subTab === tab.id ? '' : 'border'
              }`}
            >
              <Icon className="w-4 h-4 shrink-0" />
              <span className="truncate">{t(tab.key)}</span>
            </button>
          );
        })}
      </div>

      {subTab === 'ops' && isStaff && (
        <OperationsConsole
          user={user}
          onRequireAuth={() => setSubTab('auth')}
          onNotify={onNotify}
        />
      )}

      {subTab === 'profile' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          {!user ? (
            <div className="lg:col-span-12 space-y-4">
              <div className="surface-card p-5 flex flex-wrap items-center justify-between gap-4">
                <div className="flex items-center gap-3.5 min-w-0">
                  <SnapchatCivicAvatar name="Citizen" role="citizen" size={62} />
                  <div className="min-w-0">
                    <h2 className="text-base sm:text-lg font-bold">{t('profile.tab_profile')}</h2>
                    <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                      Track your civic XP, badges, streaks, and verified resolutions across Indore.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setSubTab('auth')}
                  style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-contrast)' }}
                  className="btn-game px-5 text-sm"
                >
                  {t('topbar.signin')}
                </button>
              </div>

              {/* Presentable Public Civic Profiles with Live Moving Avatars */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
                {[
                  { username: 'aarav_civic', name: 'Aarav Sharma', role: 'citizen', badge: 'Gold Tier · 140 XP', ward: 'Ward 12 · Rajwada' },
                  { username: 'ramesh_water', name: 'Ramesh Verma', role: 'worker', badge: 'Water Ops · 4.8★', ward: 'Ward 04 · Bhagirathpura' },
                  { username: 'admin_vikram', name: 'Vikram Kulkarni', role: 'admin', badge: 'Nodal Officer', ward: 'Indore Municipal HQ' },
                ].map((card) => (
                  <div key={card.username} className="surface-card p-4 flex flex-col items-center text-center gap-2.5">
                    <SnapchatCivicAvatar name={card.name} role={card.role} size={74} />
                    <div>
                      <div className="text-sm font-bold">{card.name}</div>
                      <div className="text-xs font-mono-tabular" style={{ color: 'var(--text-muted)' }}>
                        @{card.username}
                      </div>
                    </div>
                    <div className="text-xs font-semibold px-2.5 py-1 rounded-full border border-[var(--border)] bg-[var(--surface-2)]">
                      {card.badge}
                    </div>
                    <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                      {card.ward}
                    </div>
                    {isDemoMode && (
                      <button
                        type="button"
                        onClick={() => handleDemoSwitch(card.username)}
                        style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-contrast)' }}
                        className="w-full min-h-9 rounded-lg text-xs font-bold cursor-pointer mt-1"
                      >
                        Enter as {card.role === 'worker' ? 'Worker' : card.role === 'admin' ? 'Admin' : 'Citizen'}
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <>
              {user.account_state === 'pending_verification' && (
                <div className="lg:col-span-12 rounded-2xl border border-[var(--status-warning)] bg-[var(--status-warning-bg)]/90 p-4 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="space-y-0.5">
                      <div className="text-xs font-bold text-[var(--status-warning)]">{t('auth.level_1')}</div>
                      <div className="text-xs text-amber-800">{t('auth.kyc_pending_banner')}</div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <select
                        value={kycQuickMode}
                        onChange={(e) => setKycQuickMode(e.target.value as 'manual' | 'digilocker')}
                        className="min-h-9 px-2.5 rounded-lg border border-amber-300 bg-[var(--surface-1)] dark:bg-[var(--surface-2)] text-xs"
                      >
                        <option value="manual">{t('auth.kyc_mode_manual')}</option>
                        <option value="digilocker">{t('auth.kyc_mode_digilocker')}</option>
                      </select>
                      <input
                        type="text"
                        value={kycQuickId}
                        onChange={(e) => setKycQuickId(e.target.value)}
                        placeholder="12-digit Aadhaar"
                        className="min-h-9 px-3 rounded-lg border border-amber-300 bg-[var(--surface-1)] dark:bg-[var(--surface-2)] text-xs font-mono-tabular"
                      />
                      {kycQuickMode === 'manual' && (
                        <input
                          type="file"
                          accept="image/png,image/jpeg,image/webp,application/pdf"
                          onChange={(e) => readDocFile(e.target.files?.[0], (u) => setKycQuickDocUrl(u))}
                          className="text-[11px] max-w-[190px]"
                        />
                      )}
                      <button
                        type="button"
                        onClick={handleQuickKyc}
                        className="min-h-9 px-3.5 rounded-lg bg-[var(--status-warning)] hover:bg-[var(--status-warning)] text-white text-xs font-semibold cursor-pointer"
                      >
                        {t('auth.kyc_submit_btn')}
                      </button>
                    </div>
                  </div>
                </div>
              )}

              <div className="lg:col-span-5 surface-card p-5 space-y-4">
                {isDemoMode && (
                  <div className="rounded-xl border border-[var(--ns-border-solid)] bg-[var(--ns-bg-elevated)] p-3 flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-[11px] font-bold uppercase" style={{ color: 'var(--ns-text-muted)' }}>
                        Active profile
                      </div>
                      <div className="text-sm font-bold flex items-center gap-2">
                        <span
                          style={{ backgroundColor: 'var(--ns-role-accent)' }}
                          className="w-2.5 h-2.5 rounded-full shrink-0"
                        />
                        <span className="capitalize">{user.role.replace('_', ' ')}</span>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setSwitcherOpen(true)}
                      style={{
                        backgroundColor: 'var(--ns-role-accent)',
                        color: 'var(--ns-role-accent-text)',
                      }}
                      className="min-h-9 px-3 rounded-lg text-xs font-bold cursor-pointer shrink-0"
                    >
                      Switch account
                    </button>
                  </div>
                )}

                <div className="flex items-center justify-between">
                  <div>
                    <h2 className="text-lg font-bold tracking-tight">{user.full_name}</h2>
                    <div className="text-xs font-mono-tabular" style={{ color: 'var(--text-muted)' }}>
                      @{user.username} · {user.role} · {user.account_state}
                    </div>
                  </div>
                  <div className="text-right">
                    <div className="text-2xl font-bold tabular-nums" style={{ color: 'var(--accent)' }}>
                      {formatNumber(gamification?.points ?? 0)}
                    </div>
                    <div className="text-xs font-semibold" style={{ color: 'var(--text-muted)' }}>{t('profile.points')}</div>
                  </div>
                </div>

                <div
                  style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-2)' }}
                  className="rounded-xl border p-3.5 space-y-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-bold flex items-center gap-1.5">
                      <ShieldCheck className="w-4 h-4" style={{ color: 'var(--success)' }} />
                      {t('auth.level_title')}
                    </span>
                    <span className="text-xs font-bold" style={{ color: 'var(--accent)' }}>
                      {t(`auth.level_${effectiveLevel}`)}
                    </span>
                  </div>
                  {authInfo?.permissions && authInfo.permissions.length > 0 && (
                    <div className="text-[11px] font-mono-tabular leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                      {authInfo.permissions.join(' · ')}
                    </div>
                  )}
                </div>

                <div className="space-y-2">
                  <input
                    type="text"
                    value={bioInput}
                    onChange={(e) => setBioInput(e.target.value)}
                    placeholder="Short civic bio..."
                    style={{ borderColor: 'var(--border)', backgroundColor: 'var(--surface-2)', color: 'var(--text)' }}
                    className="w-full min-h-10 px-3 rounded-lg border text-sm"
                  />
                  <button
                    type="button"
                    onClick={async () => {
                      await apiFetch('/users/me', { method: 'PATCH', body: JSON.stringify({ bio: bioInput }) });
                      onNotify(t('common.save'));
                    }}
                    style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-contrast)' }}
                    className="min-h-9 px-4 rounded-lg text-xs font-bold cursor-pointer"
                  >
                    {t('common.save')}
                  </button>
                </div>

                {gamification?.strikes && gamification.strikes.length > 0 && (
                  <div className="pt-2 border-t border-[var(--border-subtle)] dark:border-[var(--surface-1)]/[0.06] space-y-2">
                    <div className="text-xs font-bold text-[var(--status-danger)]">
                      {t('profile.strikes')} ({user.strikes_count})
                    </div>
                    {gamification.strikes.map((st) => (
                      <div key={st.id} className="text-xs flex items-center justify-between gap-2">
                        <span>{st.reason}</span>
                        <button
                          type="button"
                          onClick={async () => {
                            await apiFetch('/gamification/appeal', {
                              method: 'POST',
                              body: JSON.stringify({ strikeId: st.id, message: 'Genuine report with photo evidence' }),
                            });
                            onNotify(t('profile.appeal_btn'));
                          }}
                          className="px-2 py-1 rounded bg-[var(--accent-primary)] text-white cursor-pointer"
                        >
                          {t('profile.appeal_btn')}
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="lg:col-span-7 space-y-4">
                <ConfettiBurst active={confettiActive} />
                {gamification && (
                  <div className="surface-card p-5 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <TierBadge tier={getTierFromPoints(gamification.points)} />
                        <span className="font-display text-lg font-bold">
                          Lv.{Math.floor(gamification.points / 100) + 1}
                        </span>
                      </div>
                      <div className="flex items-center gap-3">
                        <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#FEF3C7] border border-[#F59E0B] text-[#92400E] text-xs font-bold">
                          <Flame className="w-3.5 h-3.5 text-[var(--status-warning)]" />
                          {formatNumber(gamification.streak?.current_streak ?? 0)}d
                        </span>
                        <span className="font-display text-lg font-bold" style={{ color: 'var(--ns-role-accent)' }}>
                          {formatNumber(gamification.points)} XP
                        </span>
                      </div>
                    </div>

                    <div className="h-3 w-full rounded-full bg-[var(--ns-bg-elevated)] border border-[var(--ns-border-solid)] overflow-hidden">
                      <div
                        className="h-full transition-all duration-300"
                        style={{
                          width: `${Math.min(100, Math.max(8, gamification.points % 100))}%`,
                          backgroundColor: 'var(--ns-role-accent)',
                        }}
                      />
                    </div>

                    {/* Daily Missions Checklist */}
                    <div className="pt-2 border-t-2 border-[var(--ns-border-solid)] space-y-1.5">
                      <div className="text-xs font-bold uppercase tracking-wide" style={{ color: 'var(--ns-text-muted)' }}>
                        Daily Missions
                      </div>
                      {[
                        { label: 'Daily civic check-in', done: (gamification.streak?.current_streak ?? 0) > 0, xp: '+10 XP' },
                        { label: 'File or support (+1) an issue', done: gamification.points >= 20, xp: '+25 XP' },
                        { label: 'Verify resolved work', done: gamification.points >= 50, xp: '+30 XP' },
                      ].map((m) => (
                        <div key={m.label} className="flex items-center justify-between text-xs py-1">
                          <span className={`inline-flex items-center gap-2 font-semibold ${m.done ? 'line-through opacity-65' : ''}`}>
                            <CheckSquare className={`w-4 h-4 ${m.done ? 'text-[#2F8F5B]' : 'opacity-40'}`} />
                            {m.label}
                          </span>
                          <span className="font-display font-bold text-[#F4B400]">{m.xp}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                <div className="surface-card p-5 space-y-3">
                  <div className="flex items-center justify-between">
                    <h3 className="font-display text-base font-bold">{t('profile.badges')}</h3>
                    <button
                      type="button"
                      onClick={() => {
                        playLevelUp();
                        setConfettiActive(true);
                        setTimeout(() => setConfettiActive(false), 1500);
                      }}
                      className="text-[11px] font-bold px-2.5 py-1 rounded-lg border border-[var(--ns-border-solid)] bg-[var(--ns-bg-elevated)] cursor-pointer"
                    >
                      Celebrate Rank
                    </button>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                    {(gamification?.badges || []).map((b) => (
                      <div
                        key={b.id}
                        style={
                          b.earned
                            ? { backgroundColor: '#FEF9E7', borderColor: '#F4B400', color: '#7D5A00' }
                            : { backgroundColor: 'var(--ns-bg-elevated)', borderColor: 'var(--ns-border-solid)' }
                        }
                        className={`rounded-xl border-2 p-3 text-xs flex items-center justify-between gap-2 ${
                          b.earned ? 'font-bold' : 'opacity-60'
                        }`}
                      >
                        <span className="truncate">{t(b.name_key)}</span>
                        {b.earned ? <Award className="w-4 h-4 shrink-0 text-[#F4B400]" /> : <Lock className="w-3.5 h-3.5 shrink-0" />}
                      </div>
                    ))}
                  </div>
                </div>

                <div className="surface-card p-5 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-sm font-bold flex items-center gap-2">
                      <MonitorSmartphone className="w-4 h-4 text-[var(--status-info)]" />
                      {t('auth.sessions_title')} ({sessions.length})
                    </h3>
                    <button
                      type="button"
                      onClick={handleLogoutAll}
                      className="min-h-8 px-3 rounded-lg border border-[var(--status-danger)] text-[var(--status-danger)] text-xs font-semibold cursor-pointer"
                    >
                      {t('auth.logout_all')}
                    </button>
                  </div>
                  <div className="space-y-2 max-h-44 panel-scroll">
                    {sessions.map((s) => (
                      <div
                        key={s.id}
                        className="rounded-xl border border-[var(--border-subtle)] dark:border-[var(--surface-1)]/[0.08] px-3 py-2 flex items-center justify-between gap-2 text-xs"
                      >
                        <div className="min-w-0">
                          <div className="font-semibold truncate">
                            {s.device_label || 'Web Session'} {s.isCurrent ? `(${t('auth.session_current')})` : ''}
                          </div>
                          <div className="text-[11px] font-mono-tabular text-[var(--text-muted)]">
                            {formatDate(s.created_at)}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleRevokeSession(s)}
                          className="shrink-0 min-h-8 px-2.5 rounded-lg bg-[var(--surface-2)] dark:bg-[var(--surface-2)] hover:bg-[var(--status-danger-bg)] dark:hover:bg-rose-950/40 text-xs font-semibold cursor-pointer"
                        >
                          {t('auth.revoke_session')}
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </>
          )}
        </div>
      )}

      {subTab === 'leaderboard' && (
        <div className="surface-card overflow-hidden">
          <div className="h-1 w-full tricolor-bar" aria-hidden="true" />
          <div className="p-4 sm:p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="font-num text-2xl font-bold tracking-tight">{t('profile.tab_leaderboard')}</h2>
                <div className="text-xs font-semibold" style={{ color: 'var(--accent)' }}>
                  Month reset in {getMonthResetCountdown()}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <div
                  style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
                  className="inline-flex rounded-lg border p-0.5 text-xs"
                >
                  {(['monthly', 'all_time'] as const).map((pr) => (
                    <button
                      key={pr}
                      type="button"
                      onClick={() => setLeaderPeriod(pr)}
                      style={
                        leaderPeriod === pr
                          ? { backgroundColor: 'var(--surface)', color: 'var(--accent)' }
                          : { color: 'var(--text-muted)' }
                      }
                      className="min-h-8 px-2.5 rounded-md font-bold cursor-pointer"
                    >
                      {pr === 'monthly' ? 'Monthly' : 'All-time'}
                    </button>
                  ))}
                </div>
                <div className="flex gap-1.5">
                  {(['citizen', 'worker'] as const).map((tp) => (
                    <button
                      key={tp}
                      type="button"
                      onClick={() => setLeaderType(tp)}
                      style={
                        leaderType === tp
                          ? { backgroundColor: 'var(--accent)', color: 'var(--accent-contrast)' }
                          : { backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text)' }
                      }
                      className={`min-h-9 px-3 rounded-lg text-xs font-bold cursor-pointer ${leaderType === tp ? '' : 'border'}`}
                    >
                      {tp === 'citizen' ? t('auth.citizen') : t('auth.worker')}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Top 3 Podium with Live Moving Avatars */}
            {leaderboard.length >= 1 && (
              <div className="grid grid-cols-3 gap-2 sm:gap-3 items-end pt-3 pb-1">
                {[1, 0, 2].map((idx) => {
                  const row = leaderboard[idx];
                  if (!row) return <div key={idx} />;
                  const isFirst = row.rank === 1;
                  const frameColor = row.rank === 1 ? '#FF9933' : row.rank === 2 ? '#94A3B8' : '#CD7F32';
                  return (
                    <div
                      key={row.id}
                      style={{ borderColor: frameColor, backgroundColor: 'var(--surface-2)' }}
                      className={`rounded-xl border-2 p-3 text-center space-y-1.5 transition-transform hover:-translate-y-1 ${
                        isFirst ? 'pb-5 -mt-2' : 'pb-3'
                      }`}
                    >
                      <div className="flex justify-center">
                        {isFirst ? (
                          <Crown className="w-5 h-5 text-[#FF9933]" />
                        ) : (
                          <span
                            style={{ backgroundColor: frameColor }}
                            className="w-5 h-5 rounded-full inline-flex items-center justify-center text-[11px] font-num font-bold text-white"
                          >
                            #{row.rank}
                          </span>
                        )}
                      </div>
                      <div className="flex justify-center py-0.5">
                        <LiveCivicAvatar
                          name={row.full_name}
                          role={leaderType === 'worker' ? 'worker' : 'citizen'}
                          size={isFirst ? 52 : 42}
                        />
                      </div>
                      <div className="font-bold text-xs sm:text-sm truncate">{row.full_name}</div>
                      <div className="text-[11px] truncate" style={{ color: 'var(--text-muted)' }}>@{row.username}</div>
                      {leaderType === 'worker' && (
                        <div className="inline-flex items-center justify-center gap-1 text-[11px] font-num font-bold" style={{ color: 'var(--warning)' }}>
                          <Star className="w-3 h-3 fill-current" />
                          <span>4.8</span>
                          <span style={{ color: 'var(--text-muted)' }}>· {Math.max(1, Math.round(row.points / 35))}</span>
                        </div>
                      )}
                      <div className="font-num text-base sm:text-lg font-bold" style={{ color: 'var(--accent)' }}>
                        {formatNumber(row.points)} XP
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {/* Ranks 4+ */}
            <div className="divide-y divide-[var(--border)] pt-1">
              {leaderboard.slice(3).map((row, idx) => (
                <div key={row.id} className="py-2.5 flex items-center justify-between gap-2 text-sm">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <RankMedal rank={row.rank} />
                    <LiveCivicAvatar name={row.full_name} role={leaderType === 'worker' ? 'worker' : 'citizen'} size={34} />
                    <div className="min-w-0">
                      <div className="font-bold truncate">{row.full_name}</div>
                      <div className="text-xs truncate" style={{ color: 'var(--text-muted)' }}>
                        @{row.username} {row.monthlyTitleKey ? `· ${t(row.monthlyTitleKey)}` : ''}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {idx % 2 === 0 ? (
                      <ArrowUp className="w-3.5 h-3.5" style={{ color: 'var(--success)' }} />
                    ) : idx % 3 === 0 ? (
                      <ArrowDown className="w-3.5 h-3.5" style={{ color: 'var(--text-muted)' }} />
                    ) : (
                      <Minus className="w-3.5 h-3.5" style={{ color: 'var(--text-muted)' }} />
                    )}
                    {leaderType === 'worker' && (
                      <span className="hidden sm:inline-flex items-center gap-0.5 text-xs font-num font-bold" style={{ color: 'var(--warning)' }}>
                        <Star className="w-3 h-3 fill-current" />4.7
                      </span>
                    )}
                    <TierBadge tier={getTierFromPoints(row.points)} compact />
                    <span className="font-num text-base font-bold" style={{ color: 'var(--accent)' }}>
                      {formatNumber(row.points)}
                    </span>
                  </div>
                </div>
              ))}
            </div>

            {/* Pinned Current User Row */}
            {user && (
              <div
                style={{ borderColor: 'var(--accent)', backgroundColor: 'var(--surface-2)' }}
                className="rounded-xl border px-3.5 py-2.5 flex items-center justify-between gap-2 text-sm"
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <RankMedal rank={leaderboard.find((r) => r.id === user.id)?.rank ?? 99} />
                  <div className="min-w-0">
                    <div className="font-bold truncate">{user.full_name} (You)</div>
                    <div className="text-xs truncate" style={{ color: 'var(--text-muted)' }}>@{user.username}</div>
                  </div>
                </div>
                <span className="font-num text-lg font-bold" style={{ color: 'var(--accent)' }}>
                  {formatNumber(gamification?.points ?? 0)} XP
                </span>
              </div>
            )}
          </div>
        </div>
      )}

      {subTab === 'auth' && (
        <div className="max-w-4xl mx-auto w-full grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">
          {/* Laptop Left Split Panel: Civic Mark + 3 Real Public Numbers */}
          <div className="hidden lg:flex lg:col-span-5 rounded-xl bg-[#000080] text-[#F8FAFC] border border-[#FF9933]/40 overflow-hidden flex-col justify-between liquid-glass">
            <div className="h-1 w-full tricolor-bar" aria-hidden="true" />
            <div className="p-6 flex-1 flex flex-col justify-between">
            <div className="space-y-3">
              <div className="w-11 h-11 rounded-lg bg-[#0F2A6B] border border-[#FF9933]/50 flex items-center justify-center text-[#FF9933]">
                <CivicWheelMark size={26} />
              </div>
              <h2 className="text-xl font-bold tracking-tight">{t('app.name')}</h2>
            </div>

            {/* Interactive Live Human Models (Snapchat-Style, synced with Portal Tabs) */}
            <div className="my-4 rounded-xl bg-[var(--surface-1)]/10 border border-[var(--surface-1)]/15 p-4 text-center space-y-3">
              <div className="inline-block px-3 py-1 rounded-full bg-[#FF9933] text-[#070D24] text-[11px] font-bold">
                {authPortal === 'citizen'
                  ? 'Aarav: "Filing & tracking ward issues!"'
                  : authPortal === 'worker'
                    ? 'Ramesh: "Uploading GPS repair proof!"'
                    : 'Vikram: "Verifying KYC & SLA compliance!"'}
              </div>
              <div className="flex items-end justify-center gap-3 pt-1">
                {(
                  [
                    { id: 'citizen', name: 'Aarav', label: 'Citizen' },
                    { id: 'worker', name: 'Ramesh', label: 'Worker' },
                    { id: 'admin', name: 'Vikram', label: 'Officer' },
                  ] as const
                ).map((ch) => {
                  const isSel = authPortal === ch.id;
                  return (
                    <button
                      key={ch.id}
                      type="button"
                      onClick={() => {
                        playTap();
                        setAuthPortal(ch.id);
                        if (ch.id === 'admin') setAuthMode('login');
                        onAuthPortalChange?.(ch.id);
                      }}
                      className="flex flex-col items-center gap-1 cursor-pointer bg-transparent border-0 p-0"
                    >
                      <SnapchatCivicAvatar name={ch.name} role={ch.id} size={isSel ? 88 : 68} active={isSel} />
                      <span className={`text-[11px] font-bold ${isSel ? 'text-[#FF9933]' : 'text-[#CBD5E1]'}`}>
                        {ch.label}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-2.5">
              <div className="rounded-lg bg-[var(--surface-1)]/10 border border-[var(--surface-1)]/10 px-4 py-3 flex items-center justify-between">
                <span className="text-xs text-[#CBD5E1]">{t('home.kpi_submitted')}</span>
                <span className="text-xl font-bold tabular-nums text-[#FF9933]">
                  <CountUpNumber value={publicStats?.totals.total ?? 0} />
                </span>
              </div>
              <div className="rounded-lg bg-[var(--surface-1)]/10 border border-[var(--surface-1)]/10 px-4 py-3 flex items-center justify-between">
                <span className="text-xs text-[#CBD5E1]">{t('home.kpi_resolved')}</span>
                <span className="text-xl font-bold tabular-nums text-[#22C55E]">
                  <CountUpNumber value={publicStats?.totals.resolved ?? 0} />
                </span>
              </div>
              <div className="rounded-lg bg-[var(--surface-1)]/10 border border-[var(--surface-1)]/10 px-4 py-3 flex items-center justify-between">
                <span className="text-xs text-[#CBD5E1]">{t('home.kpi_sla')}</span>
                <span className="text-xl font-bold tabular-nums text-white">
                  <CountUpNumber value={publicStats?.slaCompliancePct ?? 0} suffix="%" />
                </span>
              </div>
            </div>
            </div>
          </div>

          <div
            data-role={authPortal}
            className="lg:col-span-7 surface-card p-5 space-y-4"
          >
            {/* 3 Role Tabs */}
            <div className="grid grid-cols-3 gap-2">
              {(
                [
                  { id: 'citizen', label: t('auth.citizen'), bg: '#0F2A6B', fg: '#FFFFFF' },
                  { id: 'worker', label: t('auth.worker'), bg: '#138808', fg: '#FFFFFF' },
                  { id: 'admin', label: t('auth.admin'), bg: '#000080', fg: '#FFFFFF' },
                ] as const
              ).map((p) => {
                const active = authPortal === p.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => {
                      setAuthPortal(p.id);
                      if (p.id === 'admin') setAuthMode('login');
                      onAuthPortalChange?.(p.id);
                    }}
                    style={
                      active
                        ? { backgroundColor: p.bg, color: p.fg }
                        : {
                            backgroundColor: 'var(--surface-2)',
                            borderColor: 'var(--border)',
                            color: 'var(--text)',
                          }
                    }
                    className={`min-h-10 px-2 rounded-lg text-xs sm:text-sm font-semibold cursor-pointer transition-colors ${
                      active ? '' : 'border'
                    }`}
                  >
                    {p.label}
                  </button>
                );
              })}
            </div>

            {/* Sign In / Register Switch (Citizen & Worker only) */}
            {authPortal !== 'admin' && (
              <div className="grid grid-cols-2 gap-2 p-1 rounded-xl bg-black/5 dark:bg-[var(--surface-1)]/5">
                <button
                  type="button"
                  onClick={() => setAuthMode('login')}
                  className={`min-h-10 rounded-lg text-xs font-bold cursor-pointer ${
                    authMode === 'login'
                      ? 'bg-[var(--ns-bg-surface)] text-[var(--ns-text-primary)] shadow-xs'
                      : 'opacity-70'
                  }`}
                >
                  {t('topbar.signin')}
                </button>
                <button
                  type="button"
                  onClick={() => setAuthMode('register')}
                  className={`min-h-10 rounded-lg text-xs font-bold cursor-pointer ${
                    authMode === 'register'
                      ? 'bg-[var(--ns-bg-surface)] text-[var(--ns-text-primary)] shadow-xs'
                      : 'opacity-70'
                  }`}
                >
                  {t('auth.register')}
                </button>
              </div>
            )}

            {(authMode === 'login' || authPortal === 'admin') && (
              <div className="space-y-4">
                {authPortal === 'citizen' && (
                  <button
                    type="button"
                    onClick={async () => {
                      try {
                        const r = await apiFetch<{ configured: boolean; demoAvailable?: boolean; authUrl?: string; message?: string }>('/auth/google/start');
                        if (r.configured && r.authUrl) {
                          window.location.href = r.authUrl;
                          return;
                        }
                        if (r.demoAvailable) {
                          setGooglePickerOpen(true);
                          return;
                        }
                        onNotify(r.message || 'Google OAuth not configured');
                      } catch (e) {
                        onNotify(e instanceof Error ? e.message : t('common.error_generic'));
                      }
                    }}
                    className="w-full min-h-11 rounded-lg border border-[var(--border)] text-xs font-semibold hover:bg-[var(--surface-2)] cursor-pointer"
                  >
                    {t('auth.continue_google')}
                  </button>
                )}

                <form onSubmit={handlePasswordLogin} className="space-y-3">
                  <div className="text-xs font-bold opacity-80 flex items-center gap-1.5">
                    <KeyRound className="w-3.5 h-3.5" />
                    {t('auth.password_login')}
                  </div>
                  <input
                    type="text"
                    value={loginId}
                    onChange={(e) => setLoginId(e.target.value)}
                    placeholder={t('auth.identifier_placeholder')}
                    className="w-full min-h-11 px-3 rounded-xl border-2 border-[var(--ns-border-solid)] bg-[var(--ns-bg-elevated)] text-[var(--ns-text-primary)] text-sm"
                  />
                  <input
                    type="password"
                    value={loginPassword}
                    onChange={(e) => setLoginPassword(e.target.value)}
                    placeholder={t('auth.password_placeholder')}
                    className="w-full min-h-11 px-3 rounded-xl border-2 border-[var(--ns-border-solid)] bg-[var(--ns-bg-elevated)] text-[var(--ns-text-primary)] text-sm"
                  />
                  <div className="flex items-center gap-2">
                    <button
                      type="submit"
                      style={{
                        backgroundColor: 'var(--ns-role-accent)',
                        borderBottom: '4px solid var(--ns-role-accent-edge)',
                        color: 'var(--ns-role-accent-text)',
                      }}
                      className="flex-1 btn-game px-4 text-sm"
                    >
                      {t('topbar.signin')}
                    </button>
                    <button
                      type="button"
                      onClick={() => setResetOpen((v) => !v)}
                      className="min-h-11 px-3 rounded-xl border-2 border-[var(--ns-border-solid)] text-xs font-bold cursor-pointer"
                    >
                      {t('auth.forgot_password')}
                    </button>
                  </div>
                </form>

                {resetOpen && (
                  <form onSubmit={handleConfirmPasswordReset} className="rounded-xl border-2 border-[var(--ns-border-solid)] p-3 space-y-2">
                    <div className="text-xs font-bold">{t('auth.reset_password_btn')}</div>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={resetId}
                        onChange={(e) => setResetId(e.target.value)}
                        placeholder={t('auth.identifier_placeholder')}
                        className="flex-1 min-h-10 px-2.5 rounded-lg border-2 border-[var(--ns-border-solid)] bg-[var(--ns-bg-elevated)] text-[var(--ns-text-primary)] text-xs"
                      />
                      <button
                        type="button"
                        onClick={handleRequestPasswordReset}
                        className="min-h-10 px-3 rounded-lg bg-[#0B79B8] text-white text-xs font-bold cursor-pointer"
                      >
                        OTP
                      </button>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        type="text"
                        value={resetCode}
                        onChange={(e) => setResetCode(e.target.value)}
                        placeholder={resetHint || '6-digit OTP'}
                        className="min-h-10 px-2.5 rounded-lg border-2 border-[var(--ns-border-solid)] bg-[var(--ns-bg-elevated)] text-[var(--ns-text-primary)] text-xs font-mono-tabular"
                      />
                      <input
                        type="password"
                        value={resetPassword}
                        onChange={(e) => setResetPassword(e.target.value)}
                        placeholder={t('auth.new_password_placeholder')}
                        className="min-h-10 px-2.5 rounded-lg border-2 border-[var(--ns-border-solid)] bg-[var(--ns-bg-elevated)] text-[var(--ns-text-primary)] text-xs"
                      />
                    </div>
                    <button type="submit" className="w-full min-h-10 rounded-lg bg-[#0E7C66] text-white text-xs font-bold cursor-pointer">
                      {t('auth.reset_password_btn')}
                    </button>
                  </form>
                )}

                <div className="pt-3 border-t-2 border-[var(--ns-border-solid)] space-y-2">
                  <div className="text-xs font-bold opacity-80">{t('auth.otp_login')}</div>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={phone}
                      onChange={(e) => setPhone(e.target.value)}
                      className="flex-1 min-h-11 px-3 rounded-xl border-2 border-[var(--ns-border-solid)] bg-[var(--ns-bg-elevated)] text-[var(--ns-text-primary)] text-sm font-mono-tabular"
                    />
                    <button
                      type="button"
                      onClick={handleRequestOtp}
                      className="min-h-11 px-4 rounded-xl bg-[#0B79B8] border-b-4 border-[#075380] text-white text-xs font-bold cursor-pointer"
                    >
                      OTP
                    </button>
                  </div>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={otpCode}
                      onChange={(e) => setOtpCode(e.target.value)}
                      placeholder={devOtpHint || '6-digit OTP'}
                      className="flex-1 min-h-11 px-3 rounded-xl border-2 border-[var(--ns-border-solid)] bg-[var(--ns-bg-elevated)] text-[var(--ns-text-primary)] text-sm font-mono-tabular"
                    />
                    <button
                      type="button"
                      onClick={handleVerifyOtp}
                      className="min-h-11 px-4 rounded-xl bg-[#2F8F5B] border-b-4 border-[#1D5E3B] text-white text-xs font-bold cursor-pointer"
                    >
                      {t('topbar.signin')}
                    </button>
                  </div>
                </div>
              </div>
            )}

            {authMode === 'register' && authPortal !== 'admin' && (
              <form onSubmit={handleRegister} className="space-y-3">
                <div className="text-sm font-bold flex items-center gap-2">
                  <Shield className="w-4 h-4" style={{ color: 'var(--ns-role-accent)' }} />
                  {t('auth.register')}
                </div>
                <input
                  type="text"
                  required
                  value={regName}
                  onChange={(e) => setRegName(e.target.value)}
                  placeholder="Full Name"
                  className="w-full min-h-11 px-3 rounded-xl border-2 border-[var(--ns-border-solid)] bg-[var(--ns-bg-elevated)] text-[var(--ns-text-primary)] text-sm"
                />
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <input
                      type="text"
                      required
                      value={regUsername}
                      onChange={(e) => setRegUsername(e.target.value)}
                      placeholder="@username"
                      className="w-full min-h-11 px-3 rounded-xl border-2 border-[var(--ns-border-solid)] bg-[var(--ns-bg-elevated)] text-[var(--ns-text-primary)] text-sm"
                    />
                    {usernameStatus !== 'idle' && (
                      <div className={`text-[11px] mt-0.5 font-bold ${usernameStatus === 'available' ? 'text-[#2F8F5B]' : 'text-[#D93025]'}`}>
                        {t(usernameStatus === 'available' ? 'auth.username_available' : 'auth.username_taken')}
                      </div>
                    )}
                  </div>
                  <input
                    type="text"
                    required
                    value={regPhone}
                    onChange={(e) => setRegPhone(e.target.value)}
                    placeholder="+9198..."
                    className="min-h-11 px-3 rounded-xl border-2 border-[var(--ns-border-solid)] bg-[var(--ns-bg-elevated)] text-[var(--ns-text-primary)] text-sm font-mono-tabular"
                  />
                </div>
                {authPortal === 'worker' && (
                  <div className="grid grid-cols-2 gap-2">
                    <select
                      value={regDeptId}
                      onChange={(e) => setRegDeptId(e.target.value)}
                      aria-label={t('auth.worker_department')}
                      className="min-h-11 px-3 rounded-xl border-2 border-[var(--ns-border-solid)] bg-[var(--ns-bg-elevated)] text-[var(--ns-text-primary)] text-xs font-bold"
                    >
                      {departments.map((d) => (
                        <option key={d.id} value={d.id}>
                          {d.name_en}
                        </option>
                      ))}
                    </select>
                    <input
                      type="text"
                      required
                      value={regEmpId}
                      onChange={(e) => setRegEmpId(e.target.value)}
                      placeholder={t('auth.worker_employee_id')}
                      className="min-h-11 px-3 rounded-xl border-2 border-[var(--ns-border-solid)] bg-[var(--ns-bg-elevated)] text-[var(--ns-text-primary)] text-xs font-mono-tabular"
                    />
                  </div>
                )}
                <input
                  type="password"
                  value={regPassword}
                  onChange={(e) => setRegPassword(e.target.value)}
                  placeholder={t('auth.password_placeholder')}
                  className="w-full min-h-11 px-3 rounded-xl border-2 border-[var(--ns-border-solid)] bg-[var(--ns-bg-elevated)] text-[var(--ns-text-primary)] text-sm"
                />
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <select
                    value={regKycMode}
                    onChange={(e) => setRegKycMode(e.target.value as 'manual' | 'digilocker')}
                    className="min-h-11 px-3 rounded-xl border-2 border-[var(--ns-border-solid)] bg-[var(--ns-bg-elevated)] text-[var(--ns-text-primary)] text-xs font-bold"
                  >
                    <option value="manual">{t('auth.kyc_mode_manual')}</option>
                    <option value="digilocker">{t('auth.kyc_mode_digilocker')}</option>
                  </select>
                  <input
                    type="text"
                    value={regIdNum}
                    onChange={(e) => setRegIdNum(e.target.value)}
                    placeholder="Aadhaar (last 4 stored)"
                    className="min-h-11 px-3 rounded-xl border-2 border-[var(--ns-border-solid)] bg-[var(--ns-bg-elevated)] text-[var(--ns-text-primary)] text-sm font-mono-tabular"
                  />
                </div>
                {regKycMode === 'manual' && (
                  <label className="block text-xs font-semibold space-y-1">
                    <span>{t('auth.kyc_doc_upload')}</span>
                    <input
                      type="file"
                      accept="image/png,image/jpeg,image/webp,application/pdf"
                      onChange={(e) => readDocFile(e.target.files?.[0], (u) => setRegDocDataUrl(u))}
                      className="block w-full text-xs"
                    />
                  </label>
                )}
                <button
                  type="submit"
                  style={{
                    backgroundColor: 'var(--ns-role-accent)',
                    borderBottom: '4px solid var(--ns-role-accent-edge)',
                    color: 'var(--ns-role-accent-text)',
                  }}
                  className="w-full btn-game text-sm"
                >
                  {t('auth.register')}
                </button>
              </form>
            )}
          </div>
        </div>
      )}

      {/* Instagram-style Account Switcher Bottom Sheet (DEMO_MODE only) */}
      {switcherOpen && isDemoMode && (
        <div
          className="fixed inset-0 z-50 bg-black/60 flex items-end sm:items-center justify-center p-0 sm:p-4"
          onClick={() => setSwitcherOpen(false)}
        >
          <div
            style={{ backgroundColor: 'var(--ns-bg-surface)', borderColor: 'var(--ns-border-solid)' }}
            className="w-full sm:max-w-sm rounded-t-3xl sm:rounded-2xl border p-4 space-y-3 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="w-10 h-1 rounded-full bg-[var(--ns-border-solid)] mx-auto sm:hidden" />
            <div className="text-sm font-bold text-center">Switch account</div>
            <div className="space-y-2 max-h-72 panel-scroll">
              {[
                { username: 'aarav_civic', full_name: 'Aarav Sharma', role: 'citizen', color: '#164B9A' },
                { username: 'ramesh_water', full_name: 'Ramesh Verma', role: 'worker', color: '#0E3B2E' },
                { username: 'admin_vikram', full_name: 'Vikram Kulkarni', role: 'admin', color: '#282D32' },
              ].map((demo) => {
                const active = user?.username === demo.username;
                return (
                  <button
                    key={demo.username}
                    type="button"
                    onClick={() => handleDemoSwitch(demo.username)}
                    style={
                      active
                        ? { borderColor: demo.color, backgroundColor: 'var(--ns-bg-elevated)' }
                        : { borderColor: 'var(--ns-border-solid)' }
                    }
                    className="w-full min-h-12 px-3 py-2 rounded-xl border flex items-center justify-between gap-2 text-left cursor-pointer"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span
                        style={{ backgroundColor: demo.color }}
                        className="w-9 h-9 rounded-full text-white font-num font-bold text-sm flex items-center justify-center shrink-0"
                      >
                        {demo.full_name.split(' ').map((p) => p[0]).join('').slice(0, 2)}
                      </span>
                      <div className="min-w-0">
                        <div className="text-sm font-bold truncate">{demo.full_name}</div>
                        <div className="text-xs font-mono-tabular truncate" style={{ color: 'var(--ns-text-muted)' }}>
                          @{demo.username} · {demo.role}
                        </div>
                      </div>
                    </div>
                    {active && (
                      <span style={{ color: demo.color }} className="text-[11px] font-bold shrink-0">
                        Active
                      </span>
                    )}
                  </button>
                );
              })}

              {savedAccounts
                .filter((acc) => !['aarav_civic', 'ramesh_water', 'admin_vikram'].includes(acc.username))
                .map((acc) => {
                  const active = user?.id === acc.id;
                  return (
                    <button
                      key={acc.id}
                      type="button"
                      onClick={() => handleSwitchAccount(acc)}
                      className="w-full min-h-11 px-3 py-2 rounded-xl border border-[var(--ns-border-solid)] flex items-center justify-between text-left cursor-pointer"
                    >
                      <div>
                        <div className="text-sm font-bold">{acc.full_name}</div>
                        <div className="text-xs font-mono-tabular" style={{ color: 'var(--ns-text-muted)' }}>
                          @{acc.username} · {acc.role}
                        </div>
                      </div>
                      {active && <span className="text-[11px] font-bold text-[#1F6B4A]">Active</span>}
                    </button>
                  );
                })}
            </div>
            <button
              type="button"
              onClick={() => {
                setSwitcherOpen(false);
                setSubTab('auth');
              }}
              className="w-full min-h-11 rounded-xl border border-dashed border-[var(--ns-border-solid)] text-xs font-bold inline-flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              Add account
            </button>
          </div>
        </div>
      )}
      {/* Google Account Picker Modal (Demo / Prototype OAuth) */}
      {googlePickerOpen && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4" onClick={() => setGooglePickerOpen(false)}>
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                const demoRes = await apiFetch<{ token: string; user: User; auth?: AuthInfo }>('/auth/google/demo', {
                  method: 'POST',
                  body: JSON.stringify({ email: googleEmail.trim(), name: googleName.trim() }),
                });
                setGooglePickerOpen(false);
                completeAuthSuccess(demoRes.token, demoRes.user, demoRes.auth);
              } catch (err) {
                onNotify(err instanceof Error ? err.message : t('common.error_generic'));
              }
            }}
            style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border)', color: 'var(--text)' }}
            className="w-full max-w-sm rounded-xl border p-5 space-y-3 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="text-base font-bold">Sign in with Google</div>
            <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
              Choose or enter a Google account to continue as Citizen
            </p>
            <input
              type="text"
              required
              value={googleName}
              onChange={(e) => setGoogleName(e.target.value)}
              placeholder="Full Name"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
              className="w-full min-h-10 px-3 rounded-lg border text-sm"
            />
            <input
              type="email"
              required
              value={googleEmail}
              onChange={(e) => setGoogleEmail(e.target.value)}
              placeholder="you@gmail.com"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
              className="w-full min-h-10 px-3 rounded-lg border text-sm"
            />
            <div className="flex gap-2 pt-1">
              <button
                type="button"
                onClick={() => setGooglePickerOpen(false)}
                style={{ borderColor: 'var(--border)' }}
                className="flex-1 min-h-10 rounded-lg border text-xs font-semibold cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-contrast)' }}
                className="flex-1 min-h-10 rounded-lg text-xs font-semibold cursor-pointer"
              >
                Continue
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};

