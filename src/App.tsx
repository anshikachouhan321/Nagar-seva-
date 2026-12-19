import React, { useCallback, useEffect, useState } from 'react';
import {
  Command,
  Compass,
  Download,
  Droplets,
  FilePlus2,
  Home,
  ListChecks,
  Mic,
  Monitor,
  Moon,
  Palette,
  PanelLeftClose,
  PanelLeftOpen,
  ShieldAlert,
  Smartphone,
  Sun,
  User as UserIcon,
  WifiOff,
} from 'lucide-react';
import { I18nProvider, LANG_OPTIONS, type SupportedLang, useI18n } from './i18n';
import {
  apiFetch,
  getAuthToken,
  hasSessionHint,
  logoutSession,
  refreshAuthSession,
  setAuthToken,
  useOnlineStatus,
  usePWAInstall,
} from './lib/api';
import type { AuthInfo, Category, User, Ward } from './lib/types';
import { HomeView, type AppTab } from './components/HomeView';
import { ComplaintsView } from './components/ComplaintsView';
import { FileComplaintWizard } from './components/FileComplaintWizard';
import { WaterModule } from './components/WaterModule';
import { CivicUtilitiesView } from './components/CivicUtilitiesView';
import { ProfileAndGamificationView } from './components/ProfileAndGamificationView';
import { SosDrawer } from './components/SosDrawer';
import { AiAssistantDrawer } from './components/AiAssistantDrawer';
import { ApkInstallModal } from './components/ApkInstallModal';
import { NamasteIntro } from './components/NamasteIntro';
import { ThemeStudioModal } from './components/ThemeStudioModal';
import { ThemeProvider, useTheme } from './lib/theme';
import { ErrorBoundary } from './components/ui/ErrorBoundary';
import { CivicWheelMark } from './components/ui/GameUI';
import { playSosWarning, playTap, unlockAudio } from './lib/sound';

function readInitialSidebarCollapsed(): boolean {
  try {
    return localStorage.getItem('nagarseva_sidebar_collapsed') === '1';
  } catch {
    return false;
  }
}

function deriveRoleTheme(u: User | null, portal: 'citizen' | 'worker' | 'admin'): 'citizen' | 'worker' | 'admin' {
  if (!u) return portal;
  if (u.role === 'worker') return 'worker';
  if (['dept_officer', 'admin', 'super_admin'].includes(u.role)) return 'admin';
  return 'citizen';
}

const ShellInner: React.FC = () => {
  const { lang, setLang, t } = useI18n();
  const isOnline = useOnlineStatus();
  const { isInstallable, install } = usePWAInstall();

  const { mode: themeMode, dark, setMode: setThemeMode } = useTheme();
  const [themeStudioOpen, setThemeStudioOpen] = useState(false);

  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(readInitialSidebarCollapsed);
  const [activeTab, setActiveTab] = useState<AppTab>('home');
  const [user, setUser] = useState<User | null>(null);
  const [authInfo, setAuthInfo] = useState<AuthInfo | null>(null);
  const [authPortal, setAuthPortal] = useState<'citizen' | 'worker' | 'admin'>('citizen');
  const [categories, setCategories] = useState<Category[]>([]);
  const [wards, setWards] = useState<Ward[]>([]);
  const [selectedTicketId, setSelectedTicketId] = useState<string | null>(null);
  const [sosOpen, setSosOpen] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [phoneFrame, setPhoneFrame] = useState(false);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [apkOpen, setApkOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  // Short branded intro/loader (<1.5s, once per session, skippable)
  const [introProgress, setIntroProgress] = useState(0);
  const [showIntro, setShowIntro] = useState(() => {
    try {
      if (typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        return false;
      }
      if (sessionStorage.getItem('nagarseva_intro_seen') === '1') return false;
      sessionStorage.setItem('nagarseva_intro_seen', '1');
      return true;
    } catch {
      return false;
    }
  });

  useEffect(() => {
    if (!showIntro) return;
    let pct = 0;
    const iv = setInterval(() => {
      pct = Math.min(100, pct + 12);
      setIntroProgress(pct);
      if (pct >= 100) {
        clearInterval(iv);
        setShowIntro(false);
      }
    }, 110);
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowIntro(false);
    };
    window.addEventListener('keydown', onEsc);
    return () => {
      clearInterval(iv);
      window.removeEventListener('keydown', onEsc);
    };
  }, [showIntro]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCmdOpen((v) => !v);
      } else if (e.key === 'Escape') {
        setCmdOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const [complaintPrefill, setComplaintPrefill] = useState<{
    title?: string;
    description?: string;
    categoryCode?: string;
  } | null>(null);
  const [tankerPrefill, setTankerPrefill] = useState<{
    quantityLitres?: number;
    urgency?: 'normal' | 'urgent' | 'emergency';
  } | null>(null);

  const notify = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => {
      setToast((curr) => (curr === msg ? null : curr));
    }, 3400);
  }, []);

  useEffect(() => {
    const onFirstTap = () => unlockAudio();
    window.addEventListener('pointerdown', onFirstTap, { once: true });
    return () => window.removeEventListener('pointerdown', onFirstTap);
  }, []);

  const toggleSidebar = () => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('nagarseva_sidebar_collapsed', next ? '1' : '0');
      } catch {
        // ignore
      }
      return next;
    });
  };

  useEffect(() => {
    apiFetch<{ categories: Category[]; wards: Ward[] }>('/complaints/meta')
      .then((r) => {
        setCategories(r.categories);
        setWards(r.wards);
      })
      .catch(() => {});

    const restore = async () => {
      try {
        const sp = new URLSearchParams(window.location.search);
        const oauthToken = sp.get('oauth_token');
        const oauthErr = sp.get('oauth_error');
        if (oauthToken) {
          setAuthToken(oauthToken);
          window.history.replaceState({}, '', window.location.pathname);
        } else if (oauthErr) {
          window.history.replaceState({}, '', window.location.pathname);
          notify(oauthErr.replace(/_/g, ' '));
        }
      } catch {
        // ignore
      }
      if (getAuthToken()) {
        try {
          const r = await apiFetch<{ user: User; auth?: AuthInfo }>('/auth/me');
          setUser(r.user);
          if (r.auth) setAuthInfo(r.auth);
          return;
        } catch {
          setAuthToken(null);
        }
      }
      if (hasSessionHint()) {
        const refreshed = await refreshAuthSession();
        if (refreshed) {
          setUser(refreshed.user);
          setAuthInfo(refreshed.auth);
        }
      }
    };
    restore();
  }, []);

  const handleUserChange = useCallback((nextUser: User | null, nextAuth?: AuthInfo | null) => {
    setUser(nextUser);
    if (!nextUser) {
      setAuthInfo(null);
      return;
    }
    if (nextAuth) {
      setAuthInfo(nextAuth);
      return;
    }
    apiFetch<AuthInfo>('/auth/permissions')
      .then(setAuthInfo)
      .catch(() => {});
  }, []);

  const handleSignOut = async () => {
    await logoutSession();
    setUser(null);
    setAuthInfo(null);
    setActiveTab('profile');
    notify(t('topbar.signout'));
  };

  const roleTheme = deriveRoleTheme(user, authPortal);

  const navItems: Array<{ id: AppTab; key: string; icon: React.ComponentType<{ className?: string }> }> =
    user?.role === 'worker'
      ? [
          { id: 'home', key: 'nav.home', icon: Home },
          { id: 'complaints', key: 'nav.complaints', icon: ListChecks },
          { id: 'water', key: 'nav.water', icon: Droplets },
          { id: 'profile', key: 'nav.profile', icon: UserIcon },
        ]
      : user && ['dept_officer', 'admin', 'super_admin'].includes(user.role)
        ? [
            { id: 'home', key: 'nav.home', icon: Home },
            { id: 'complaints', key: 'nav.complaints', icon: ListChecks },
            { id: 'water', key: 'nav.water', icon: Droplets },
            { id: 'civic', key: 'nav.civic', icon: Compass },
            { id: 'profile', key: 'nav.profile', icon: UserIcon },
          ]
        : [
            { id: 'home', key: 'nav.home', icon: Home },
            { id: 'complaints', key: 'nav.complaints', icon: ListChecks },
            { id: 'file', key: 'nav.file', icon: FilePlus2 },
            { id: 'water', key: 'nav.water', icon: Droplets },
            { id: 'civic', key: 'nav.civic', icon: Compass },
            { id: 'profile', key: 'nav.profile', icon: UserIcon },
          ];

  const mobileTabs: Array<{ id: AppTab; key: string; icon: React.ComponentType<{ className?: string }>; isCenter?: boolean }> = [
    { id: 'home', key: 'nav.home', icon: Home },
    { id: 'complaints', key: 'nav.complaints', icon: ListChecks },
    { id: 'file', key: 'nav.file', icon: FilePlus2, isCenter: true },
    { id: 'water', key: 'nav.water', icon: Droplets },
    { id: 'profile', key: 'nav.profile', icon: UserIcon },
  ];

  return (
    <div
      data-role={roleTheme}
      className={
        phoneFrame
          ? 'h-[100dvh] w-full flex items-center justify-center p-4 overflow-hidden'
          : 'h-[100dvh] w-full overflow-hidden'
      }
      style={phoneFrame ? { backgroundColor: 'var(--bg-subtle)' } : undefined}
    >
      <div
        style={{ backgroundColor: 'var(--bg)', color: 'var(--text)' }}
        className={`${
          phoneFrame
            ? 'w-[390px] h-[844px] max-h-full rounded-3xl border border-[var(--border)] shadow-2xl relative'
            : 'h-[100dvh] w-full'
        } overflow-hidden flex flex-col`}
      >
        {/* Vibrant Tricolor Top Ribbon */}
        <div className="h-[4px] w-full shrink-0 tricolor-bar" aria-hidden="true" />

        {/* Header */}
        <header
          style={{
            backgroundColor: 'var(--surface)',
            borderBottom: '1px solid var(--border)',
          }}
          className="shrink-0 h-14 px-3 sm:px-5 flex items-center justify-between gap-2 z-20"
        >
          <div className="flex items-center gap-2 min-w-0">
            {!phoneFrame && (
              <button
                type="button"
                onClick={toggleSidebar}
                aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
                style={{
                  backgroundColor: 'var(--surface-2)',
                  borderColor: 'var(--border)',
                  color: 'var(--text)',
                }}
                className="hidden lg:inline-flex min-w-10 min-h-10 rounded-lg border items-center justify-center cursor-pointer"
              >
                {sidebarCollapsed ? <PanelLeftOpen className="w-4 h-4" /> : <PanelLeftClose className="w-4 h-4" />}
              </button>
            )}
            <button
              type="button"
              onClick={() => setActiveTab('home')}
              className="flex items-center gap-2 min-w-0 min-h-10 cursor-pointer"
            >
              <span
                style={{ color: 'var(--accent)', backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
                className="w-8 h-8 rounded-lg border flex items-center justify-center shrink-0"
              >
                <CivicWheelMark size={20} />
              </span>
              <span className="text-base font-semibold tracking-tight truncate">{t('app.name')}</span>
            </button>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2">
            {!isOnline && (
              <span
                style={{ borderColor: 'var(--warning)', color: 'var(--warning)' }}
                className="hidden sm:inline-flex items-center gap-1 px-2 py-1 rounded-md border text-xs font-medium"
              >
                <WifiOff className="w-3.5 h-3.5" />
                {t('topbar.offline')}
              </span>
            )}

            {/* Theme Studio Trigger */}
            <button
              type="button"
              onClick={() => {
                playTap();
                setThemeStudioOpen(true);
              }}
              title="Theme Studio (5 OS Themes)"
              aria-label="Open Theme Studio"
              style={{
                backgroundColor: 'var(--surface-2)',
                borderColor: 'var(--border)',
                color: 'var(--accent)',
              }}
              className="h-9 px-2.5 rounded-lg border flex items-center gap-1.5 text-xs font-semibold cursor-pointer transition-colors"
            >
              <Palette className="w-3.5 h-3.5" />
              <span className="hidden md:inline">Themes</span>
            </button>

            {/* Compact Segmented Theme Switch (Light / Dark / System) */}
            <div
              role="group"
              aria-label="Theme mode"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
              className="hidden sm:inline-flex rounded-lg border p-0.5"
            >
              {(
                [
                  { id: 'light' as const, icon: Sun, label: 'Light' },
                  { id: 'dark' as const, icon: Moon, label: 'Dark' },
                  { id: 'system' as const, icon: Monitor, label: 'System' },
                ] as const
              ).map((opt) => {
                const Icon = opt.icon;
                const active = themeMode === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setThemeMode(opt.id)}
                    title={opt.label}
                    aria-label={opt.label}
                    style={
                      active
                        ? { backgroundColor: 'var(--surface)', color: 'var(--accent)' }
                        : { color: 'var(--text-muted)' }
                    }
                    className="w-8 h-8 rounded-md flex items-center justify-center cursor-pointer transition-colors"
                  >
                    <Icon className="w-3.5 h-3.5" />
                  </button>
                );
              })}
            </div>

            {/* Command Palette Trigger */}
            <button
              type="button"
              onClick={() => setApkOpen(true)}
              title="Install App / APK"
              aria-label="Install App / APK"
              style={{
                backgroundColor: 'var(--surface-2)',
                borderColor: 'var(--border)',
                color: 'var(--accent)',
              }}
              className="inline-flex min-h-10 px-2.5 rounded-lg border text-xs font-semibold items-center gap-1 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">APK</span>
            </button>

            <button
              type="button"
              onClick={() => setCmdOpen(true)}
              title="Quick commands (Ctrl+K)"
              aria-label="Quick commands"
              style={{
                backgroundColor: 'var(--surface)',
                borderColor: 'var(--border)',
                color: 'var(--text-muted)',
              }}
              className="hidden md:inline-flex min-h-10 px-2.5 rounded-lg border text-xs font-medium items-center gap-1 cursor-pointer"
            >
              <Command className="w-3.5 h-3.5" />
              <span>K</span>
            </button>

            <button
              type="button"
              onClick={() => setPhoneFrame((v) => !v)}
              title={phoneFrame ? 'Desktop view' : 'Phone view (390x844)'}
              aria-label="Toggle Phone View"
              style={{
                backgroundColor: 'var(--surface)',
                borderColor: 'var(--border)',
                color: 'var(--text)',
              }}
              className="hidden lg:inline-flex min-w-10 min-h-10 px-2.5 rounded-lg border items-center gap-1.5 text-xs font-medium cursor-pointer"
            >
              {phoneFrame ? <Monitor className="w-4 h-4" /> : <Smartphone className="w-4 h-4" />}
            </button>

            <select
              aria-label={t('topbar.language')}
              value={lang}
              onChange={(e) => setLang(e.target.value as SupportedLang)}
              style={{
                backgroundColor: 'var(--surface)',
                borderColor: 'var(--border)',
                color: 'var(--text)',
              }}
              className="min-h-10 px-2 rounded-lg border text-xs font-medium cursor-pointer"
            >
              {LANG_OPTIONS.map((opt) => (
                <option key={opt.code} value={opt.code}>
                  {opt.native}
                </option>
              ))}
            </select>

            <button
              type="button"
              onClick={() => {
                playSosWarning();
                setSosOpen(true);
              }}
              style={{ backgroundColor: 'var(--danger)', color: '#ffffff' }}
              className="min-h-10 px-3 rounded-lg text-xs font-semibold inline-flex items-center gap-1 cursor-pointer"
            >
              <ShieldAlert className="w-3.5 h-3.5" />
              <span>{t('topbar.sos')}</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('profile')}
              aria-label={t('nav.profile')}
              style={{
                backgroundColor: 'var(--surface)',
                borderColor: 'var(--border)',
                color: 'var(--text)',
              }}
              className="min-h-10 px-3 rounded-lg border text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
            >
              <UserIcon className="w-4 h-4" style={{ color: 'var(--accent)' }} />
              <span className="max-w-20 truncate hidden sm:inline">{user ? `@${user.username}` : t('topbar.signin')}</span>
            </button>
          </div>
        </header>

        {/* Main Body */}
        <div className="relative flex-1 min-h-0 flex overflow-hidden">
          {/* Persistent Blurred Ashoka Chakra Across Every Page */}
          <div className="pointer-events-none absolute inset-0 overflow-hidden z-0" aria-hidden="true">
            <CivicWheelMark size={660} className="chakra-watermark" />
          </div>
          {/* Collapsible Laptop Sidebar */}
          <aside
            style={{
              backgroundColor: 'var(--surface)',
              borderRight: '1px solid var(--border)',
            }}
            className={`${phoneFrame ? 'hidden' : 'hidden lg:flex'} ${
              sidebarCollapsed ? 'w-[68px]' : 'w-56'
            } shrink-0 flex-col justify-between p-2.5 transition-[width] duration-200`}
          >
            <nav className="space-y-1">
              {navItems.map((item) => {
                const Icon = item.icon;
                const active = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    title={sidebarCollapsed ? t(item.key) : undefined}
                    onClick={() => {
                      playTap();
                      setActiveTab(item.id);
                    }}
                    style={
                      active
                        ? { backgroundColor: 'var(--accent)', color: 'var(--accent-contrast)' }
                        : { color: 'var(--text)' }
                    }
                    className={`w-full min-h-10 ${
                      sidebarCollapsed ? 'justify-center px-0' : 'px-3 justify-start'
                    } rounded-lg text-sm font-medium flex items-center gap-2.5 cursor-pointer transition-colors`}
                  >
                    <Icon className="w-4 h-4 shrink-0" />
                    {!sidebarCollapsed && <span className="truncate">{t(item.key)}</span>}
                  </button>
                );
              })}
            </nav>

            {user && !sidebarCollapsed && (
              <div
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
                className="rounded-lg border p-2.5 text-xs space-y-0.5"
              >
                <div className="font-semibold truncate">{user.full_name}</div>
                <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  @{user.username} · {user.role}
                </div>
              </div>
            )}
          </aside>

          {/* Internal Scrollable Workspace */}
          <main className="relative z-10 flex-1 min-w-0 panel-scroll p-3 sm:p-5">
            <div key={activeTab} className="page-enter">
            <ErrorBoundary
              fallbackTitle={t('common.error_generic')}
              retryLabel={t('common.retry')}
              onReset={() => setActiveTab('home')}
            >
              {activeTab === 'home' && (
                <HomeView
                  user={user}
                  onNavigate={setActiveTab}
                  onOpenTicket={(id) => {
                    setSelectedTicketId(id);
                    setActiveTab('complaints');
                  }}
                  onOpenSos={() => setSosOpen(true)}
                  onNotify={notify}
                />
              )}

              {activeTab === 'complaints' && (
                <ComplaintsView
                  user={user}
                  categories={categories}
                  wards={wards}
                  selectedTicketId={selectedTicketId}
                  onSelectTicket={setSelectedTicketId}
                  onNotify={notify}
                  onRequireAuth={() => setActiveTab('profile')}
                />
              )}

              {activeTab === 'file' && (
                <FileComplaintWizard
                  user={user}
                  categories={categories}
                  prefillDraft={complaintPrefill}
                  onFiled={(id) => {
                    setComplaintPrefill(null);
                    setSelectedTicketId(id);
                    setActiveTab('complaints');
                  }}
                  onRequireAuth={() => setActiveTab('profile')}
                  onNotify={notify}
                />
              )}

              {activeTab === 'water' && (
                <WaterModule
                  user={user}
                  prefillTanker={tankerPrefill}
                  onRequireAuth={() => setActiveTab('profile')}
                  onNotify={notify}
                />
              )}

              {activeTab === 'civic' && <CivicUtilitiesView user={user} onNotify={notify} />}

              {activeTab === 'profile' && (
                <ProfileAndGamificationView
                  user={user}
                  authInfo={authInfo}
                  onUserChange={handleUserChange}
                  onSignOut={handleSignOut}
                  dark={dark}
                  onToggleDark={() => setThemeMode(dark ? 'light' : 'dark')}
                  isInstallable={isInstallable}
                  onInstall={install}
                  onNavigate={(tab) => setActiveTab(tab)}
                  onNotify={notify}
                  onAuthPortalChange={setAuthPortal}
                  initialSubTab={user ? 'profile' : 'auth'}
                />
              )}
            </ErrorBoundary>
            </div>
          </main>
        </div>

        {/* Phone Bottom Bar: 5 items */}
        <nav
          style={{ backgroundColor: 'var(--surface)', borderTop: '1px solid var(--border)' }}
          className={`${phoneFrame ? 'grid' : 'lg:hidden grid'} shrink-0 h-16 grid-cols-5 items-center px-1 z-20`}
        >
          {mobileTabs.map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            if (tab.isCenter) {
              return (
                <div key={tab.id} className="flex items-center justify-center">
                  <button
                    type="button"
                    onClick={() => {
                      playTap();
                      setActiveTab(tab.id);
                    }}
                    aria-label={t(tab.key)}
                    style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-contrast)' }}
                    className="-mt-4 w-12 h-12 rounded-xl flex items-center justify-center shadow-sm cursor-pointer"
                  >
                    <Icon className="w-5 h-5" />
                  </button>
                </div>
              );
            }
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  playTap();
                  setActiveTab(tab.id);
                }}
                style={active ? { color: 'var(--accent)' } : { color: 'var(--text-muted)' }}
                className="min-h-11 flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium cursor-pointer"
              >
                <Icon className="w-5 h-5" />
                <span className="truncate max-w-[64px]">{t(tab.key)}</span>
              </button>
            );
          })}
        </nav>

        {/* Floating AI Voice Button */}
        <button
          type="button"
          onClick={() => setAiOpen(true)}
          aria-label={t('topbar.ai')}
          style={{ backgroundColor: 'var(--accent)', color: 'var(--accent-contrast)' }}
          className={`${
            phoneFrame ? 'absolute bottom-20 right-4' : 'fixed bottom-20 lg:bottom-5 right-4 lg:right-5'
          } z-30 w-12 h-12 rounded-full flex items-center justify-center shadow-md cursor-pointer`}
        >
          <span className="ai-pulse-ring" aria-hidden="true" />
          <Mic className="w-5 h-5 relative" />
        </button>

        {/* Branded Intro Loader (<1.5s, once per session, skippable) */}
        {showIntro && (
          <div
            onClick={() => setShowIntro(false)}
            className="fixed inset-0 z-[60] bg-[#070D24] text-[#F8FAFC] flex flex-col items-center justify-center p-6 cursor-pointer"
          >
            <div className="max-w-xs w-full space-y-4 text-center">
              <div className="mx-auto w-12 h-12 rounded-xl bg-[#0F1B3D] border border-[#FF9933]/50 flex items-center justify-center text-[#FF9933]">
                <CivicWheelMark size={28} />
              </div>
              <div className="text-lg font-bold tracking-tight">{t('app.name')}</div>
              <div className="h-1.5 w-full rounded-full bg-[#192A56] overflow-hidden">
                <div
                  className="h-full tricolor-bar transition-[width] duration-100 ease-out"
                  style={{ width: `${introProgress}%` }}
                />
              </div>
              <div className="flex items-center justify-between text-xs text-[#C1CAD2] tabular-nums">
                <span>Loading workspace</span>
                <span>{introProgress}%</span>
              </div>
              <div className="text-[11px] text-[#858F99]">Click or press Esc to skip</div>
            </div>
          </div>
        )}

        {/* Command Palette (Cmd/Ctrl+K) */}
        {cmdOpen && (
          <div
            className="fixed inset-0 z-50 bg-black/50 flex items-start justify-center pt-20 p-4"
            onClick={() => setCmdOpen(false)}
          >
            <div
              style={{ backgroundColor: 'var(--surface)', borderColor: 'var(--border)' }}
              className="w-full max-w-md rounded-xl border p-4 space-y-3 shadow-xl"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between text-xs font-semibold" style={{ color: 'var(--text-muted)' }}>
                <span>Quick navigation</span>
                <span className="font-mono-tabular">Esc</span>
              </div>
              <div className="grid grid-cols-1 gap-1.5">
                {[
                  { label: 'File complaint', tab: 'file' as AppTab },
                  { label: 'Track ticket', tab: 'complaints' as AppTab },
                  { label: 'Order tanker', tab: 'water' as AppTab },
                  { label: 'Switch account', tab: 'profile' as AppTab },
                ].map((cmd) => (
                  <button
                    key={cmd.label}
                    type="button"
                    onClick={() => {
                      setActiveTab(cmd.tab);
                      setCmdOpen(false);
                    }}
                    style={{ borderColor: 'var(--border)', color: 'var(--text)' }}
                    className="min-h-10 px-3 rounded-lg border text-left text-sm font-medium hover:bg-[var(--surface-2)] cursor-pointer"
                  >
                    {cmd.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* Toast */}
        {toast && (
          <div
            style={{ backgroundColor: 'var(--text)', color: 'var(--surface)' }}
            className={`${
              phoneFrame ? 'absolute bottom-20' : 'fixed bottom-20 lg:bottom-5'
            } left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-lg text-xs font-medium shadow-lg max-w-[90vw] truncate animate-fade-up`}
          >
            {toast}
          </div>
        )}

        <SosDrawer open={sosOpen} onClose={() => setSosOpen(false)} onNotify={notify} />
        <ApkInstallModal
          open={apkOpen}
          onClose={() => setApkOpen(false)}
          isInstallable={isInstallable}
          onInstallPwa={install}
        />
        <AiAssistantDrawer
          open={aiOpen}
          onClose={() => setAiOpen(false)}
          onConfirmComplaintDraft={(draft) => {
            setComplaintPrefill(draft);
            setActiveTab('file');
          }}
          onConfirmTankerDraft={(draft) => {
            setTankerPrefill(draft);
            setActiveTab('water');
          }}
        />
        <ThemeStudioModal open={themeStudioOpen} onClose={() => setThemeStudioOpen(false)} />
      </div>
    </div>
  );
};

export default function App() {
  return (
    <ThemeProvider>
      <I18nProvider>
        <NamasteIntro />
        <ShellInner />
      </I18nProvider>
    </ThemeProvider>
  );
}
