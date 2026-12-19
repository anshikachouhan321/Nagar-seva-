import React, { useEffect } from 'react';
import { Check, Monitor, Moon, Palette, Sun, X } from 'lucide-react';
import { OS_THEMES, useTheme, type ColorMode } from '../lib/theme';
import { playTap } from '../lib/sound';

interface ThemeStudioModalProps {
  open: boolean;
  onClose: () => void;
}

export const ThemeStudioModal: React.FC<ThemeStudioModalProps> = ({ open, onClose }) => {
  const { osTheme, mode, dark, setOsTheme, setMode } = useTheme();

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const modes: { id: ColorMode; label: string; icon: React.ReactNode }[] = [
    { id: 'light', label: 'Light', icon: <Sun className="h-3.5 w-3.5" /> },
    { id: 'dark', label: 'Dark', icon: <Moon className="h-3.5 w-3.5" /> },
    { id: 'system', label: 'System', icon: <Monitor className="h-3.5 w-3.5" /> },
  ];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ backgroundColor: 'rgba(6, 10, 20, 0.56)', backdropFilter: 'blur(6px)' }}
      role="dialog"
      aria-modal="true"
      aria-label="Theme Studio"
      onClick={onClose}
    >
      <div
        className="theme-glass w-full max-w-lg overflow-hidden"
        style={{
          borderRadius: 'var(--radius-lg)',
          color: 'var(--text-primary)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div
          className="flex items-center justify-between px-5 py-4"
          style={{ borderBottom: '1px solid var(--border-subtle)' }}
        >
          <div className="flex items-center gap-2.5">
            <div
              className="flex h-9 w-9 items-center justify-center"
              style={{
                background: 'var(--accent-soft)',
                color: 'var(--accent-primary)',
                borderRadius: 'var(--radius-sm)',
              }}
            >
              <Palette className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-bold leading-tight" style={{ color: 'var(--text-primary)' }}>
                Theme Studio
              </h2>
              <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                5 OS-inspired design systems · Instant switch
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              playTap();
              onClose();
            }}
            aria-label="Close Theme Studio"
            className="flex h-8 w-8 items-center justify-center transition-colors"
            style={{
              borderRadius: 'var(--radius-sm)',
              color: 'var(--text-muted)',
              backgroundColor: 'var(--surface-2)',
            }}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="space-y-4 p-5 max-h-[75dvh] overflow-y-auto panel-scroll">
          {/* Light / Dark / System Segmented Switch */}
          <div>
            <div className="mb-2 text-[11px] font-semibold uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>
              Appearance Mode
            </div>
            <div
              className="grid grid-cols-3 gap-1 p-1"
              style={{
                backgroundColor: 'var(--surface-2)',
                borderRadius: 'var(--radius-md)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              {modes.map((m) => {
                const active = mode === m.id;
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => {
                      playTap();
                      setMode(m.id);
                    }}
                    className="flex h-9 items-center justify-center gap-1.5 text-xs font-semibold transition-colors"
                    style={{
                      borderRadius: 'var(--radius-sm)',
                      backgroundColor: active ? 'var(--accent-primary)' : 'transparent',
                      color: active ? 'var(--text-on-accent)' : 'var(--text-secondary)',
                    }}
                  >
                    {m.icon}
                    <span>{m.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 5 OS Theme Cards */}
          <div>
            <div className="mb-2 text-[11px] font-semibold uppercase tracking-wider" style={{ color: 'var(--text-muted)' }}>
              Design Language
            </div>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              {OS_THEMES.map((t) => {
                const active = osTheme === t.id;
                const swatches = dark ? t.darkSwatches : t.lightSwatches;
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => {
                      playTap();
                      setOsTheme(t.id);
                    }}
                    className="flex flex-col items-start gap-2 p-3 text-left transition-all"
                    style={{
                      borderRadius: 'var(--radius-md)',
                      backgroundColor: active ? 'var(--accent-soft)' : 'var(--surface-1)',
                      border: active
                        ? '1.5px solid var(--accent-primary)'
                        : '1px solid var(--border-subtle)',
                      boxShadow: active ? 'var(--accent-glow)' : 'var(--shadow-sm)',
                    }}
                  >
                    <div className="flex w-full items-center justify-between gap-2">
                      <span className="text-xs font-bold" style={{ color: 'var(--text-primary)' }}>
                        {t.name}
                      </span>
                      <div className="flex items-center gap-1">
                        {swatches.map((hex, i) => (
                          <span
                            key={i}
                            className="h-3.5 w-3.5 rounded-full"
                            style={{
                              backgroundColor: hex,
                              border: '1px solid var(--border-strong)',
                            }}
                          />
                        ))}
                        {active && (
                          <span
                            className="ml-1 flex h-4 w-4 items-center justify-center rounded-full"
                            style={{
                              backgroundColor: 'var(--accent-primary)',
                              color: 'var(--text-on-accent)',
                            }}
                          >
                            <Check className="h-2.5 w-2.5" />
                          </span>
                        )}
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                        {t.tagline}
                      </div>
                      <div className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                        {t.material}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
