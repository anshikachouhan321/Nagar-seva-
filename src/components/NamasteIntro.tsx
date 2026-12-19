import React, { useEffect, useState } from 'react';
import { CivicWheelMark } from './ui/GameUI';

const STORAGE_KEY = 'nagarseva_namaste_seen';

export const NamasteIntro: React.FC = () => {
  const [visible, setVisible] = useState<boolean>(() => {
    try {
      if (typeof window === 'undefined') return false;
      if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return false;
      return sessionStorage.getItem(STORAGE_KEY) !== '1';
    } catch {
      return false;
    }
  });
  const [closing, setClosing] = useState(false);

  const dismiss = () => {
    setClosing(true);
    try {
      sessionStorage.setItem(STORAGE_KEY, '1');
    } catch {
      // ignore
    }
    window.setTimeout(() => setVisible(false), 320);
  };

  useEffect(() => {
    if (!visible) return;
    const timer = window.setTimeout(() => dismiss(), 2000);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') dismiss();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('keydown', onKey);
    };
  }, [visible]);

  if (!visible) return null;

  return (
    <div
      role="status"
      aria-label="Namaste Welcome"
      onClick={dismiss}
      style={{
        backgroundColor: 'var(--bg-canvas)',
        color: 'var(--text-primary)',
        transition: 'opacity 320ms ease, transform 320ms ease',
        opacity: closing ? 0 : 1,
        transform: closing ? 'scale(1.02)' : 'scale(1)',
      }}
      className="fixed inset-0 z-[100] flex flex-col items-center justify-center p-6 cursor-pointer select-none overflow-hidden"
    >
      {/* Subtle Tricolor Top Accent */}
      <div className="absolute top-0 left-0 right-0 h-1.5 tricolor-bar" aria-hidden="true" />

      {/* Soft Rotating Ashoka Chakra Backdrop */}
      <div
        className="pointer-events-none absolute inset-0 flex items-center justify-center opacity-[0.06]"
        aria-hidden="true"
      >
        <CivicWheelMark size={360} />
      </div>

      {/* Central Namaste Card */}
      <div className="relative z-10 flex flex-col items-center text-center space-y-5 max-w-sm">
        {/* Glowing Halo + Animated Joining Hands */}
        <div className="relative w-32 h-32 flex items-center justify-center">
          <div
            className="namaste-halo absolute inset-0 rounded-full"
            style={{
              background:
                'radial-gradient(circle, rgba(255,153,51,0.34) 0%, rgba(19,136,8,0.16) 58%, transparent 78%)',
            }}
            aria-hidden="true"
          />

          <svg viewBox="0 0 96 96" className="relative w-28 h-28" fill="none" aria-hidden="true">
            {/* Warm Golden Rays */}
            <g className="namaste-rays">
              <path d="M48 10v10" stroke="#FF9933" strokeWidth="3" strokeLinecap="round" />
              <path d="M26 19l6 8" stroke="#FF9933" strokeWidth="2.8" strokeLinecap="round" />
              <path d="M70 19l-6 8" stroke="#138808" strokeWidth="2.8" strokeLinecap="round" />
              <path d="M16 34l9 4" stroke="#FF9933" strokeWidth="2.4" strokeLinecap="round" />
              <path d="M80 34l-9 4" stroke="#138808" strokeWidth="2.4" strokeLinecap="round" />
            </g>

            {/* Left Palm sliding in */}
            <path
              className="namaste-left"
              d="M47 28c-2.6 0-4.5 2-4.5 4.6v25.6l-9.2-6c-2-1.3-4.6-.8-5.9 1.1-1.3 1.9-.9 4.5.9 5.9l15.4 12.1c1 .8 2.1 1.2 3.3 1.2V28Z"
              fill="var(--accent-soft)"
              stroke="var(--accent-primary)"
              strokeWidth="2.4"
              strokeLinejoin="round"
            />

            {/* Right Palm sliding in */}
            <path
              className="namaste-right"
              d="M49 28c2.6 0 4.5 2 4.5 4.6v25.6l9.2-6c2-1.3 4.6-.8 5.9 1.1 1.3 1.9.9 4.5-.9 5.9L52.3 71.3c-1 .8-2.1 1.2-3.3 1.2V28Z"
              fill="var(--accent-soft)"
              stroke="var(--accent-primary)"
              strokeWidth="2.4"
              strokeLinejoin="round"
            />

            {/* Wrist / Sleeve Band */}
            <rect
              x="36"
              y="74"
              width="24"
              height="6"
              rx="3"
              fill="#FF9933"
              opacity="0.9"
            />
          </svg>
        </div>

        <div className="space-y-1.5">
          <div
            className="text-3xl sm:text-4xl font-extrabold tracking-tight"
            style={{ color: 'var(--text-primary)' }}
          >
            नमस्ते · Namaste
          </div>
          <p className="text-xs sm:text-sm font-medium" style={{ color: 'var(--text-muted)' }}>
            Welcome to <span className="font-bold" style={{ color: 'var(--accent-primary)' }}>NagarSeva</span> — Citizen Civic &amp; Water Seva
          </p>
        </div>

        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            dismiss();
          }}
          style={{
            backgroundColor: 'var(--surface-2)',
            borderColor: 'var(--border-subtle)',
            color: 'var(--text-secondary)',
            borderRadius: 'var(--radius-pill)',
          }}
          className="px-4 py-1.5 border text-[11px] font-semibold cursor-pointer"
        >
          Tap anywhere or Esc to continue
        </button>
      </div>
    </div>
  );
};
