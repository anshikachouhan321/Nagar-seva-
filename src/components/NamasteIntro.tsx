import React, { useEffect, useState } from 'react';
import { CivicWheelMark } from './ui/GameUI';

export const NamasteIntro: React.FC = () => {
  const [visible, setVisible] = useState<boolean>(() => {
    try {
      if (typeof window === 'undefined') return false;
      return !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    } catch {
      return false;
    }
  });
  const [closing, setClosing] = useState(false);

  const dismiss = () => {
    setClosing(true);
    window.setTimeout(() => setVisible(false), 380);
  };

  useEffect(() => {
    if (!visible) return;
    const timer = window.setTimeout(() => dismiss(), 2300);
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
        backgroundColor: 'color-mix(in srgb, var(--bg-canvas) 88%, transparent)',
        backdropFilter: 'blur(14px)',
        WebkitBackdropFilter: 'blur(14px)',
        color: 'var(--text-primary)',
        transition: 'opacity 380ms ease, transform 380ms ease',
        opacity: closing ? 0 : 1,
        transform: closing ? 'scale(1.03)' : 'scale(1)',
      }}
      className="fixed inset-0 z-[100] flex flex-col items-center justify-center p-6 cursor-pointer select-none overflow-hidden"
    >
      {/* Top Tricolor Accent */}
      <div className="absolute top-0 left-0 right-0 h-1.5 tricolor-bar" aria-hidden="true" />

      {/* Faint Rotating Chakra Backdrop */}
      <div
        className="pointer-events-none absolute inset-0 flex items-center justify-center opacity-[0.07]"
        aria-hidden="true"
      >
        <CivicWheelMark size={380} />
      </div>

      {/* Central Full Namaste Gesture Animation */}
      <div className="relative z-10 flex flex-col items-center text-center space-y-5 max-w-sm">
        <div className="relative w-40 h-40 flex items-center justify-center">
          {/* Glowing Saffron-Green Aura */}
          <div
            className="namaste-halo absolute inset-0 rounded-full"
            style={{
              background:
                'radial-gradient(circle, rgba(255,153,51,0.42) 0%, rgba(19,136,8,0.22) 55%, transparent 78%)',
            }}
            aria-hidden="true"
          />

          <svg viewBox="0 0 120 120" className="relative w-36 h-36" fill="none" aria-hidden="true">
            {/* Blooming Light Rays */}
            <g className="namaste-rays">
              <path d="M60 8v12" stroke="#FF9933" strokeWidth="3.5" strokeLinecap="round" />
              <path d="M32 18l8 10" stroke="#FF9933" strokeWidth="3" strokeLinecap="round" />
              <path d="M88 18l-8 10" stroke="#138808" strokeWidth="3" strokeLinecap="round" />
              <path d="M18 38l11 5" stroke="#FF9933" strokeWidth="2.6" strokeLinecap="round" />
              <path d="M102 38l-11 5" stroke="#138808" strokeWidth="2.6" strokeLinecap="round" />
            </g>

            {/* Subtle Lotus Petals Base */}
            <path
              d="M34 94c8-6 18-8 26-8s18 2 26 8c-8 4-17 6-26 6s-18-2-26-6Z"
              fill="#FF9933"
              fillOpacity="0.22"
              stroke="#FF9933"
              strokeWidth="1.8"
            />

            {/* Left Palm gliding into Namaste */}
            <path
              className="namaste-left"
              d="M59 30c-3.2 0-5.5 2.4-5.5 5.6v31.2l-11.2-7.4c-2.4-1.6-5.6-1-7.2 1.4-1.6 2.3-1.1 5.5 1.1 7.2l18.8 14.6c1.2 1 2.6 1.4 4 1.4V30Z"
              fill="var(--accent-soft)"
              stroke="var(--accent-primary)"
              strokeWidth="2.8"
              strokeLinejoin="round"
            />

            {/* Right Palm gliding into Namaste */}
            <path
              className="namaste-right"
              d="M61 30c3.2 0 5.5 2.4 5.5 5.6v31.2l11.2-7.4c2.4-1.6 5.6-1 7.2 1.4 1.6 2.3 1.1 5.5-1.1 7.2L65 82.6c-1.2 1-2.6 1.4-4 1.4V30Z"
              fill="var(--accent-soft)"
              stroke="var(--accent-primary)"
              strokeWidth="2.8"
              strokeLinejoin="round"
            />

            {/* Tricolor Wrist Band */}
            <rect x="44" y="86" width="32" height="6" rx="3" fill="#FF9933" />
          </svg>
        </div>

        <div className="space-y-1.5">
          <div className="text-3xl sm:text-4xl font-extrabold tracking-tight" style={{ color: 'var(--text-primary)' }}>
            नमस्ते · Namaste
          </div>
          <p className="text-xs sm:text-sm font-medium" style={{ color: 'var(--text-secondary)' }}>
            Welcome to <span className="font-bold" style={{ color: 'var(--accent-primary)' }}>NagarSeva</span>
          </p>
        </div>

        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            dismiss();
          }}
          style={{
            backgroundColor: 'var(--surface-1)',
            borderColor: 'var(--border-subtle)',
            color: 'var(--text-secondary)',
            borderRadius: 'var(--radius-pill)',
          }}
          className="px-4 py-1.5 border text-[11px] font-semibold cursor-pointer shadow-sm"
        >
          Tap anywhere or Esc
        </button>
      </div>
    </div>
  );
};
