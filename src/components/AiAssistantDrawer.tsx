import React, { useState } from 'react';
import { Mic, Send, Volume2, VolumeX, X } from 'lucide-react';
import { apiFetch } from '../lib/api';
import { LANG_OPTIONS, type SupportedLang, useI18n } from '../i18n';

interface ChatMessage {
  role: 'user' | 'assistant';
  text: string;
  slotOptions?: string[];
  citations?: Array<{ title: string; sourceName: string; lastVerifiedAt: string }>;
  proposedAction?: {
    type: 'complaint_draft' | 'tanker_draft';
    title?: string;
    description?: string;
    categoryCode?: string;
    quantityLitres?: number;
    urgency?: 'normal' | 'urgent' | 'emergency';
  };
}

interface AiAssistantDrawerProps {
  open: boolean;
  onClose: () => void;
  onConfirmComplaintDraft: (draft: { title?: string; description?: string; categoryCode?: string }) => void;
  onConfirmTankerDraft: (draft: { quantityLitres?: number; urgency?: 'normal' | 'urgent' | 'emergency' }) => void;
}

export const AiAssistantDrawer: React.FC<AiAssistantDrawerProps> = ({
  open,
  onClose,
  onConfirmComplaintDraft,
  onConfirmTankerDraft,
}) => {
  const { lang, setLang, t, speechLocale } = useI18n();
  const [input, setInput] = useState('');
  const [speakReplies, setSpeakReplies] = useState(true);
  const [listening, setListening] = useState(false);
  const [loading, setLoading] = useState(false);
  const [pendingSlot, setPendingSlot] = useState<{
    kind: 'complaint_location' | 'tanker_quantity';
    draft: NonNullable<ChatMessage['proposedAction']>;
  } | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      role: 'assistant',
      text: t('ai.placeholder'),
    },
  ]);

  if (!open) return null;

  const speakText = async (text: string) => {
    try {
      const tts = await apiFetch<{ audioBase64?: string; mimeType?: string; provider: string }>('/ai/tts', {
        method: 'POST',
        body: JSON.stringify({ text }),
      });
      if (tts.audioBase64) {
        const audio = new Audio(`data:${tts.mimeType || 'audio/wav'};base64,${tts.audioBase64}`);
        audio.play().catch(() => {});
        return;
      }
    } catch {
      // fall through
    }
    if ('speechSynthesis' in window) {
      const utter = new SpeechSynthesisUtterance(text.slice(0, 260));
      utter.lang = speechLocale;
      window.speechSynthesis.speak(utter);
    }
  };

  const sendMessage = async (raw?: string) => {
    const text = (raw ?? input).trim();
    if (!text || loading) return;
    if (!raw) setInput('');
    const history = messages.slice(-8).map((m) => ({ role: m.role, text: m.text }));
    setMessages((prev) => [...prev, { role: 'user', text }]);

    if (pendingSlot) {
      if (pendingSlot.kind === 'complaint_location') {
        const mergedDraft = {
          ...pendingSlot.draft,
          description: `${pendingSlot.draft.description || ''} Location/Ward: ${text}`.trim(),
        };
        setPendingSlot(null);
        setMessages((prev) => [
          ...prev,
          {
            role: 'assistant',
            text: `Got it — added "${text}". Please confirm below to open the prefilled complaint form.`,
            proposedAction: mergedDraft,
          },
        ]);
        return;
      }
      const litres = text.includes('10000') || text.includes('10,000') ? 10000 : text.includes('1000') || text.includes('1,000') ? 1000 : 5000;
      const mergedDraft = { ...pendingSlot.draft, quantityLitres: litres };
      setPendingSlot(null);
      setMessages((prev) => [
        ...prev,
        {
          role: 'assistant',
          text: `Prepared a ${litres}L tanker order draft. Confirm below to proceed.`,
          proposedAction: mergedDraft,
        },
      ]);
      return;
    }

    setLoading(true);
    try {
      const res = await apiFetch<{
        reply: string;
        citations?: ChatMessage['citations'];
        proposedAction?: ChatMessage['proposedAction'];
      }>('/ai/chat', {
        method: 'POST',
        body: JSON.stringify({ message: text, history }),
      });

      const hasLocationHint = /\b(ward|road|lane|chowk|nagar|pura|rajwada|palasia|near|sector|street|colonies|colony)\b/i.test(text);
      const hasLitreHint = /\b(1000|1,000|5000|5,000|10000|10,000)\s*l?\b/i.test(text);

      if (res.proposedAction?.type === 'complaint_draft' && !hasLocationHint) {
        setPendingSlot({ kind: 'complaint_location', draft: res.proposedAction });
        setMessages((prev) => [
          ...prev,
          {
            role: 'assistant',
            text: `${res.reply} Which ward or landmark is this issue near?`,
            slotOptions: ['Rajwada Ward 1', 'Vijay Nagar Ward 3', 'Bhagirathpura Ward 4'],
          },
        ]);
      } else if (res.proposedAction?.type === 'tanker_draft' && !hasLitreHint) {
        setPendingSlot({ kind: 'tanker_quantity', draft: res.proposedAction });
        setMessages((prev) => [
          ...prev,
          {
            role: 'assistant',
            text: `${res.reply} Select tanker capacity (1,000L, 5,000L, or 10,000L):`,
            slotOptions: ['1,000 L', '5,000 L', '10,000 L'],
          },
        ]);
      } else {
        setMessages((prev) => [
          ...prev,
          {
            role: 'assistant',
            text: res.reply,
            citations: res.citations,
            proposedAction: res.proposedAction,
          },
        ]);
      }
      if (speakReplies) speakText(res.reply);
    } catch (e) {
      setMessages((prev) => [
        ...prev,
        { role: 'assistant', text: e instanceof Error ? e.message : t('common.error_generic') },
      ]);
    } finally {
      setLoading(false);
    }
  };

  const startDictation = () => {
    const SR =
      (window as unknown as { SpeechRecognition?: new () => unknown; webkitSpeechRecognition?: new () => unknown })
        .SpeechRecognition ||
      (window as unknown as { webkitSpeechRecognition?: new () => unknown }).webkitSpeechRecognition;
    if (!SR) return;
    const rec = new SR() as {
      lang: string;
      onstart?: () => void;
      onend?: () => void;
      onerror?: () => void;
      onresult: (ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void;
      start: () => void;
    };
    rec.lang = speechLocale;
    rec.onstart = () => setListening(true);
    rec.onend = () => setListening(false);
    rec.onerror = () => setListening(false);
    rec.onresult = (ev) => {
      const txt = ev.results[0][0].transcript;
      setInput(txt);
      sendMessage(txt);
    };
    rec.start();
  };

  return (
    <div className="fixed inset-0 z-50 bg-[#071B26] text-white flex flex-col">
      {/* Top Bar */}
      <div className="shrink-0 h-14 px-4 sm:px-6 border-b border-[#164156] bg-[#0B2736] flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <span className="w-3 h-3 rounded-full bg-[#14B898]" />
          <span className="font-display text-lg font-bold tracking-wide">{t('ai.title')}</span>
        </div>
        <div className="flex items-center gap-2">
          <select
            aria-label={t('topbar.language')}
            value={lang}
            onChange={(e) => setLang(e.target.value as SupportedLang)}
            className="min-h-9 px-2.5 rounded-lg border border-[#1E536E] bg-[#0E3549] text-xs font-bold text-white cursor-pointer"
          >
            {LANG_OPTIONS.map((opt) => (
              <option key={opt.code} value={opt.code}>
                {opt.native}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => setSpeakReplies((v) => !v)}
            title={t('ai.voice_reply')}
            className={`min-h-9 px-2.5 rounded-lg text-xs font-bold inline-flex items-center gap-1 cursor-pointer ${
              speakReplies ? 'bg-[#0E7C66] text-white' : 'bg-[#12384C] text-[var(--text-secondary)]'
            }`}
          >
            {speakReplies ? <Volume2 className="w-4 h-4" /> : <VolumeX className="w-4 h-4" />}
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="min-w-9 min-h-9 rounded-lg bg-[#12384C] hover:bg-[#194A63] flex items-center justify-center cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Animated Mic Orb Hero */}
      <div className="shrink-0 py-5 flex flex-col items-center justify-center gap-2 border-b border-[#123547] bg-[#08202D]">
        <div className="relative flex items-center justify-center">
          {(listening || loading) && (
            <span className="absolute w-28 h-28 rounded-full border-2 border-[#14B898] animate-ping opacity-60" />
          )}
          <button
            type="button"
            onClick={startDictation}
            aria-label="Speak"
            style={{
              backgroundColor: listening ? '#0B79B8' : '#0E7C66',
              borderBottom: '5px solid #064438',
              boxShadow: '0 0 0 6px rgba(14, 124, 102, 0.25)',
            }}
            className="relative w-20 h-20 rounded-full flex items-center justify-center text-white active:translate-y-[2px] cursor-pointer transition-colors"
          >
            <Mic className="w-9 h-9" />
          </button>
        </div>
        <div className="text-xs font-bold tracking-wide text-[#7DD3FC]">
          {listening ? 'Listening...' : loading ? t('common.loading') : 'Tap mic to speak'}
        </div>
      </div>

      {/* Conversation Area */}
      <div className="panel-scroll flex-1 max-w-2xl w-full mx-auto p-4 space-y-3">
        {messages.map((m, i) => (
          <div key={i} className={`flex flex-col ${m.role === 'user' ? 'items-end' : 'items-start'}`}>
            <div
              className={`max-w-[85%] rounded-2xl px-4 py-2.5 text-sm whitespace-pre-wrap border-2 ${
                m.role === 'user'
                  ? 'bg-[#0B79B8] border-[#075380] text-white'
                  : 'bg-[#0F2F40] border-[#1B4C66] text-slate-100'
              }`}
            >
              {m.text}
            </div>

            {m.citations && m.citations.length > 0 && (
              <div className="mt-1 space-y-0.5 max-w-[85%]">
                {m.citations.map((c, idx) => (
                  <div key={idx} className="text-[11px] text-[#7DD3FC]">
                    {c.sourceName} · {t('civic.verified_at')} {c.lastVerifiedAt}
                  </div>
                ))}
              </div>
            )}

            {m.slotOptions && m.slotOptions.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {m.slotOptions.map((opt) => (
                  <button
                    key={opt}
                    type="button"
                    onClick={() => sendMessage(opt)}
                    className="text-xs px-3 py-1 rounded-lg border-2 border-[#0E7C66] bg-[#0B352D] text-[#A7F3D0] font-bold cursor-pointer"
                  >
                    {opt}
                  </button>
                ))}
              </div>
            )}

            {m.proposedAction?.type === 'complaint_draft' && (
              <button
                type="button"
                onClick={() => {
                  onConfirmComplaintDraft({
                    title: m.proposedAction?.title,
                    description: m.proposedAction?.description,
                    categoryCode: m.proposedAction?.categoryCode,
                  });
                  onClose();
                }}
                className="mt-2 min-h-10 px-4 rounded-xl bg-[var(--status-warning)] border-b-4 border-[#92400E] text-white text-xs font-bold cursor-pointer"
              >
                {t('ai.confirm_file')}
              </button>
            )}

            {m.proposedAction?.type === 'tanker_draft' && (
              <button
                type="button"
                onClick={() => {
                  onConfirmTankerDraft({
                    quantityLitres: m.proposedAction?.quantityLitres,
                    urgency: m.proposedAction?.urgency,
                  });
                  onClose();
                }}
                className="mt-2 min-h-10 px-4 rounded-xl bg-[#0B79B8] border-b-4 border-[#075380] text-white text-xs font-bold cursor-pointer"
              >
                {t('ai.confirm_tanker')}
              </button>
            )}
          </div>
        ))}
      </div>

      {/* Simple Text Input Underneath */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          sendMessage();
        }}
        className="shrink-0 p-3 sm:p-4 border-t border-[#164156] bg-[#0B2736]"
      >
        <div className="max-w-2xl mx-auto flex items-center gap-2">
          <input
            type="text"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder={t('ai.placeholder')}
            className="flex-1 min-h-12 px-4 rounded-xl border-2 border-[#1E536E] bg-[#071B26] text-white text-sm"
          />
          <button
            type="submit"
            disabled={loading}
            className="min-h-12 px-5 rounded-xl bg-[#0E7C66] border-b-4 border-[#085445] active:translate-y-[2px] text-white text-sm font-bold inline-flex items-center gap-1.5 cursor-pointer"
          >
            <Send className="w-4 h-4" />
            <span>{t('ai.send')}</span>
          </button>
        </div>
      </form>
    </div>
  );
};
