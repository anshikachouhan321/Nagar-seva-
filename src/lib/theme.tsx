import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';

export type OsThemeId =
  | 'apple-glass'
  | 'material-you'
  | 'windows-fluent'
  | 'samsung-oneui'
  | 'oneplus-oxygen';

export type ColorMode = 'light' | 'dark' | 'system';

export interface OsThemeMeta {
  id: OsThemeId;
  name: string;
  tagline: string;
  material: string;
  lightSwatches: [string, string, string];
  darkSwatches: [string, string, string];
}

export const OS_THEMES: OsThemeMeta[] = [
  {
    id: 'apple-glass',
    name: 'Apple Glass',
    tagline: 'iOS / macOS Liquid Frost',
    material: 'Frosted Glass · Specular 1px Rim',
    lightSwatches: ['#F4F6FB', '#FFFFFF', '#0066CC'],
    darkSwatches: ['#090D16', '#131B2E', '#3B82F6'],
  },
  {
    id: 'material-you',
    name: 'Material You',
    tagline: 'Material 3 Expressive',
    material: 'Tonal Elevation · Pill Geometry',
    lightSwatches: ['#F7F6F2', '#EAE7DD', '#145A6E'],
    darkSwatches: ['#111417', '#1D2228', '#67D4EC'],
  },
  {
    id: 'windows-fluent',
    name: 'Windows Fluent',
    tagline: 'Mica & Acrylic Depth',
    material: 'Mica Layers · Crisp 8px Radii',
    lightSwatches: ['#F2F4F8', '#FFFFFF', '#0067C0'],
    darkSwatches: ['#14171D', '#20252F', '#4CC2FF'],
  },
  {
    id: 'samsung-oneui',
    name: 'Samsung One UI',
    tagline: 'Ergonomic High-Contrast',
    material: 'Matte Cards · Bold 26px Radii',
    lightSwatches: ['#F2F3F7', '#FFFFFF', '#1454C4'],
    darkSwatches: ['#080B12', '#141A26', '#3B82F6'],
  },
  {
    id: 'oneplus-oxygen',
    name: 'OxygenOS',
    tagline: 'Minimalist Speed',
    material: 'Hairline Matte · Ember Accent',
    lightSwatches: ['#FAFAFA', '#FFFFFF', '#C81E1E'],
    darkSwatches: ['#0B0C0E', '#16181D', '#EF4444'],
  },
];

const OS_THEME_STORAGE_KEY = 'nagarseva_os_theme';
const MODE_STORAGE_KEY = 'nagarseva_theme';

function isValidOsTheme(v: string | null): v is OsThemeId {
  return OS_THEMES.some((t) => t.id === v);
}

function readInitialOsTheme(): OsThemeId {
  try {
    const v = localStorage.getItem(OS_THEME_STORAGE_KEY);
    if (isValidOsTheme(v)) return v;
  } catch {
    // ignore storage errors
  }
  return 'apple-glass';
}

function readInitialMode(): ColorMode {
  try {
    const v = localStorage.getItem(MODE_STORAGE_KEY);
    if (v === 'light' || v === 'dark' || v === 'system') return v;
  } catch {
    // ignore storage errors
  }
  return 'light';
}

function computeResolvedDark(mode: ColorMode): boolean {
  if (mode === 'dark') return true;
  if (mode === 'light') return false;
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches;
}

function applyThemeToDocument(osTheme: OsThemeId, isDark: boolean) {
  const root = document.documentElement;
  root.dataset.theme = osTheme;
  root.dataset.mode = isDark ? 'dark' : 'light';
  root.classList.toggle('dark', isDark);
}

interface ThemeContextValue {
  osTheme: OsThemeId;
  mode: ColorMode;
  dark: boolean;
  setOsTheme: (theme: OsThemeId) => void;
  setMode: (mode: ColorMode) => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

export const ThemeProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [osTheme, setOsThemeState] = useState<OsThemeId>(readInitialOsTheme);
  const [mode, setModeState] = useState<ColorMode>(readInitialMode);
  const [systemDark, setSystemDark] = useState<boolean>(() =>
    typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches
  );

  const dark = mode === 'system' ? systemDark : mode === 'dark';

  useEffect(() => {
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    if (!mq) return;
    const handler = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);

  useEffect(() => {
    applyThemeToDocument(osTheme, dark);
    try {
      localStorage.setItem(OS_THEME_STORAGE_KEY, osTheme);
      localStorage.setItem(MODE_STORAGE_KEY, mode);
    } catch {
      // ignore storage errors
    }
  }, [osTheme, mode, dark]);

  const setOsTheme = useCallback((next: OsThemeId) => {
    setOsThemeState(next);
    applyThemeToDocument(next, computeResolvedDark(mode));
  }, [mode]);

  const setMode = useCallback((next: ColorMode) => {
    setModeState(next);
    applyThemeToDocument(osTheme, computeResolvedDark(next));
  }, [osTheme]);

  return (
    <ThemeContext.Provider value={{ osTheme, mode, dark, setOsTheme, setMode }}>
      {children}
    </ThemeContext.Provider>
  );
};

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error('useTheme must be used inside ThemeProvider');
  return ctx;
}
