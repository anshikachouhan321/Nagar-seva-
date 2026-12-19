import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  LocateFixed,
  Mic,
  Save,
  Sparkles,
  Square,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  apiFetch,
  getOfflineDrafts,
  removeOfflineDraft,
  saveOfflineDraft,
  useOnlineStatus,
} from '../lib/api';
import { playPop } from '../lib/sound';
import type { Category, OfflineComplaintDraft, User } from '../lib/types';
import { useI18n } from '../i18n';
import { LeafletMap } from './LeafletMap';

interface FileComplaintWizardProps {
  user: User | null;
  categories: Category[];
  onFiled: (ticketId: string) => void;
  onRequireAuth: () => void;
  onNotify: (msg: string) => void;
  prefillDraft?: { title?: string; description?: string; categoryCode?: string } | null;
}

// Re-encode via canvas to strip EXIF metadata & cap file size (Section 11 privacy compliance)
async function stripExifAndCompress(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const maxSide = 1024;
        const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        const ctx = canvas.getContext('2d');
        if (!ctx) return reject(new Error('Canvas unavailable'));
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', 0.78));
      };
      img.onerror = reject;
      img.src = String(reader.result);
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

export const FileComplaintWizard: React.FC<FileComplaintWizardProps> = ({
  user,
  categories,
  onFiled,
  onRequireAuth,
  onNotify,
  prefillDraft,
}) => {
  const { t, speechLocale } = useI18n();
  const isOnline = useOnlineStatus();

  const [step, setStep] = useState<1 | 2 | 3 | 4>(1);
  const [categoryId, setCategoryId] = useState(categories[0]?.id || 'cat-water');
  const [subcategory, setSubcategory] = useState('');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [lat, setLat] = useState(22.7196);
  const [lng, setLng] = useState(75.8577);
  const [address, setAddress] = useState('Rajwada Circle, Ward 1, Indore');
  const [addressQuery, setAddressQuery] = useState('');
  const [addressResults, setAddressResults] = useState<Array<{ display_name: string; lat: string; lon: string }>>([]);
  const [images, setImages] = useState<string[]>([]);
  const [isAnonymous, setIsAnonymous] = useState(false);
  const [voiceNoteDataUrl, setVoiceNoteDataUrl] = useState<string | null>(null);
  const [voiceTranscript, setVoiceTranscript] = useState('');
  const [voiceDurationSec, setVoiceDurationSec] = useState<number>(0);

  const [recording, setRecording] = useState(false);
  const mediaRecRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const voiceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const voiceStartRef = useRef<number>(0);

  const [duplicates, setDuplicates] = useState<
    Array<{ id: string; ticket_id: string; title: string; distanceMeters: number; supporters_count: number }>
  >([]);
  const [submitting, setSubmitting] = useState(false);
  const [drafts, setDrafts] = useState<OfflineComplaintDraft[]>(getOfflineDrafts);

  useEffect(() => {
    if (!categories.length) return;
    if (prefillDraft?.categoryCode) {
      const matched = categories.find((c) => c.code === prefillDraft.categoryCode);
      if (matched) setCategoryId(matched.id);
    }
    if (prefillDraft?.title) setTitle(prefillDraft.title);
    if (prefillDraft?.description) setDescription(prefillDraft.description);
  }, [prefillDraft, categories]);

  const activeCategory = categories.find((c) => c.id === categoryId) || categories[0];
  const subcategories: string[] = activeCategory ? JSON.parse(activeCategory.subcategories_json) : [];

  useEffect(() => {
    if (subcategories.length && !subcategories.includes(subcategory)) {
      setSubcategory(subcategories[0]);
    }
  }, [categoryId, subcategories, subcategory]);

  useEffect(() => {
    if (step !== 3 && step !== 4) return;
    apiFetch<{ matches: typeof duplicates }>('/complaints/nearby-duplicates', {
      method: 'POST',
      body: JSON.stringify({ lat, lng, categoryId, title, description }),
    })
      .then((r) => setDuplicates(r.matches || []))
      .catch(() => {});
  }, [step, lat, lng, categoryId, title, description]);

  const handleUseGps = () => {
    if (!navigator.geolocation) {
      onNotify(t('common.error_generic'));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setLat(Number(pos.coords.latitude.toFixed(6)));
        setLng(Number(pos.coords.longitude.toFixed(6)));
      },
      () => onNotify(t('common.error_generic')),
      { enableHighAccuracy: true, timeout: 6000 }
    );
  };

  const handleAiPolish = async () => {
    if (!description.trim() && !title.trim()) return;
    try {
      const res = await apiFetch<{ title: string; description: string; categoryCode: string }>('/ai/describe', {
        method: 'POST',
        body: JSON.stringify({ text: `${title} ${description}`.trim() }),
      });
      setTitle(res.title);
      setDescription(res.description);
      const matched = categories.find((c) => c.code === res.categoryCode);
      if (matched) setCategoryId(matched.id);
    } catch (e) {
      onNotify(e instanceof Error ? e.message : t('common.error_generic'));
    }
  };

  // Auto-sync offline drafts when browser reconnects online (idempotent clientRequestKey prevents duplicates)
  useEffect(() => {
    if (!isOnline || !user || user.account_state !== 'approved' || drafts.length === 0) return;
    let cancelled = false;
    (async () => {
      for (const d of drafts) {
        if (cancelled) break;
        try {
          await apiFetch('/complaints', {
            method: 'POST',
            body: JSON.stringify({
              clientRequestKey: d.id,
              title: d.title,
              description: d.description,
              categoryId: d.categoryId,
              subcategory: d.subcategory,
              lat: d.lat,
              lng: d.lng,
              address: d.address,
              isAnonymous: d.isAnonymous,
            }),
          });
          removeOfflineDraft(d.id);
        } catch {
          break;
        }
      }
      if (!cancelled) setDrafts(getOfflineDrafts());
    })();
    return () => {
      cancelled = true;
    };
  }, [isOnline, user, drafts]);

  const toggleVoiceRecording = async () => {
    if (recording && mediaRecRef.current) {
      if (voiceTimerRef.current) clearTimeout(voiceTimerRef.current);
      setVoiceDurationSec(Math.min(120, Math.round((Date.now() - voiceStartRef.current) / 1000)));
      mediaRecRef.current.stop();
      setRecording(false);
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const rec = new MediaRecorder(stream);
      chunksRef.current = [];
      voiceStartRef.current = Date.now();
      rec.ondataavailable = (e) => {
        if (e.data.size > 0) chunksRef.current.push(e.data);
      };
      rec.onstop = async () => {
        if (voiceTimerRef.current) clearTimeout(voiceTimerRef.current);
        stream.getTracks().forEach((tr) => tr.stop());
        const blob = new Blob(chunksRef.current, { type: 'audio/webm' });
        const reader = new FileReader();
        reader.onload = async () => {
          const dataUrl = String(reader.result);
          setVoiceNoteDataUrl(dataUrl);
          const base64 = dataUrl.split(',')[1] || '';
          try {
            const stt = await apiFetch<{ transcript: string }>('/ai/transcribe', {
              method: 'POST',
              body: JSON.stringify({ audioBase64: base64, mimeType: 'audio/webm' }),
            });
            setVoiceTranscript(stt.transcript);
            if (!description.trim()) setDescription(stt.transcript);
          } catch {
            // fallback handled gracefully
          }
        };
        reader.readAsDataURL(blob);
      };
      mediaRecRef.current = rec;
      rec.start();
      setRecording(true);
      voiceTimerRef.current = setTimeout(() => {
        if (mediaRecRef.current && mediaRecRef.current.state === 'recording') {
          setVoiceDurationSec(120);
          mediaRecRef.current.stop();
          setRecording(false);
        }
      }, 120_000);
    } catch {
      // Browser SpeechRecognition fallback or clean notice
      const SR = (window as unknown as { SpeechRecognition?: new () => unknown; webkitSpeechRecognition?: new () => unknown })
        .SpeechRecognition ||
        (window as unknown as { webkitSpeechRecognition?: new () => unknown }).webkitSpeechRecognition;
      if (SR) {
        const recog = new SR() as { lang: string; onresult: (ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void; start: () => void };
        recog.lang = speechLocale;
        recog.onresult = (ev) => {
          const txt = ev.results[0][0].transcript;
          setVoiceTranscript(txt);
          setDescription((d) => (d ? `${d} ${txt}` : txt));
        };
        recog.start();
      } else {
        onNotify(t('common.error_generic'));
      }
    }
  };

  const handlePhotoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []).slice(0, 5 - images.length);
    const processed: string[] = [];
    for (const file of files) {
      const stripped = await stripExifAndCompress(file);
      processed.push(stripped);
    }
    setImages((prev) => [...prev, ...processed].slice(0, 5));
  };

  const handleSaveDraft = () => {
    const draft: OfflineComplaintDraft = {
      id: `draft-${Date.now()}`,
      title: title || 'Draft Complaint',
      description: description || 'Pending details',
      categoryId,
      subcategory,
      lat,
      lng,
      address,
      isAnonymous,
      savedAt: new Date().toISOString(),
    };
    saveOfflineDraft(draft);
    setDrafts(getOfflineDrafts());
    onNotify(t('wizard.save_draft'));
  };

  const handleSubmit = async (draftToClearId?: string) => {
    if (!user) {
      onRequireAuth();
      return;
    }
    if (user.account_state === 'pending_verification') {
      onNotify(t('auth.kyc_pending_banner'));
      onRequireAuth();
      return;
    }
    if (!title.trim() || !description.trim()) {
      setStep(2);
      onNotify(t('wizard.issue_title'));
      return;
    }
    if (!isOnline) {
      handleSaveDraft();
      return;
    }
    setSubmitting(true);
    try {
      const res = await apiFetch<{ complaint: { id: string; ticket_id: string } }>('/complaints', {
        method: 'POST',
        body: JSON.stringify({
          clientRequestKey: `req-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          title: title.trim(),
          description: description.trim(),
          categoryId,
          subcategory,
          lat,
          lng,
          address,
          isAnonymous,
          images,
          voiceNoteDataUrl,
          voiceTranscript,
          voiceDurationSec,
        }),
      });
      if (draftToClearId) {
        removeOfflineDraft(draftToClearId);
        setDrafts(getOfflineDrafts());
      }
      playPop();
      onNotify(res.complaint.ticket_id);
      onFiled(res.complaint.id);
    } catch (e) {
      onNotify(e instanceof Error ? e.message : t('common.error_generic'));
    } finally {
      setSubmitting(false);
    }
  };

  const steps: Array<{ n: 1 | 2 | 3 | 4; key: string }> = [
    { n: 1, key: 'wizard.step1' },
    { n: 2, key: 'wizard.step2' },
    { n: 3, key: 'wizard.step3' },
    { n: 4, key: 'wizard.step4' },
  ];

  return (
    <div className="max-w-4xl mx-auto space-y-4 pb-6">
      {user?.account_state === 'pending_verification' && (
        <div className="rounded-xl border border-[var(--status-warning)]/60 bg-[var(--status-warning-bg)]/90 p-3.5 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-xs font-medium text-[var(--status-warning)]">
            <AlertTriangle className="w-4 h-4 shrink-0 text-[var(--status-warning)]" />
            <span>{t('auth.kyc_pending_banner')}</span>
          </div>
          <button
            type="button"
            onClick={onRequireAuth}
            className="min-h-9 px-3 rounded-lg bg-[var(--status-warning)] hover:bg-[var(--status-warning)] text-white text-xs font-semibold cursor-pointer"
          >
            {t('auth.kyc_submit_btn')}
          </button>
        </div>
      )}

      <div className="surface-card p-4 sm:p-6 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="text-lg font-bold tracking-tight">{t('wizard.title')}</h1>
          <button
            type="button"
            onClick={handleSaveDraft}
            className="min-h-9 px-3 rounded-xl border border-[var(--border-subtle)] dark:border-[var(--surface-1)]/10 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
          >
            <Save className="w-3.5 h-3.5" />
            {t('wizard.save_draft')}
          </button>
        </div>

        {/* Stepper */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          {steps.map((s) => (
            <button
              key={s.n}
              type="button"
              onClick={() => setStep(s.n)}
              className={`min-h-10 px-3 rounded-xl text-xs font-semibold text-left border transition cursor-pointer ${
                step === s.n
                  ? 'bg-[var(--accent-primary)] text-white border-[var(--accent-primary)]'
                  : 'bg-[var(--surface-2)] border-[var(--border-subtle)] text-[var(--text-secondary)]'
              }`}
            >
              {t(s.key)}
            </button>
          ))}
        </div>

        {step === 1 && (
          <div className="space-y-4">
            <div className="text-sm font-semibold">{t('wizard.select_cat')}</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
              {categories.map((cat) => (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => setCategoryId(cat.id)}
                  className={`min-h-12 p-3 rounded-xl border text-left transition cursor-pointer ${
                    categoryId === cat.id
                      ? 'border-[var(--accent-primary)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                      : 'border-[var(--border-subtle)] hover:bg-[var(--surface-2)] dark:hover:bg-slate-800/50'
                  }`}
                >
                  <div className="text-sm font-semibold">{t(cat.name_key)}</div>
                  <div className="text-xs text-[var(--text-muted)]">
                    SLA: {cat.default_sla_hours}h · +{cat.base_points}
                  </div>
                </button>
              ))}
            </div>

            {subcategories.length > 0 && (
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-[var(--text-muted)]">{t('wizard.select_subcat')}</label>
                <select
                  value={subcategory}
                  onChange={(e) => setSubcategory(e.target.value)}
                  className="w-full min-h-11 px-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-2)] text-sm"
                >
                  {subcategories.map((sc) => (
                    <option key={sc} value={sc}>
                      {sc}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>
        )}

        {step === 2 && (
          <div className="space-y-4">
            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-[var(--text-muted)]">{t('wizard.issue_title')}</label>
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Broken 4-inch water main near lane 3"
                className="w-full min-h-11 px-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-2)] text-sm"
              />
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <label className="text-xs font-semibold text-[var(--text-muted)]">{t('wizard.issue_desc')}</label>
                <button
                  type="button"
                  onClick={handleAiPolish}
                  className="min-h-8 px-2.5 rounded-lg bg-[var(--accent-soft)] text-[var(--accent-primary)] text-xs font-semibold inline-flex items-center gap-1 cursor-pointer"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  {t('wizard.ai_polish')}
                </button>
              </div>
              <textarea
                rows={4}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Describe exact impact, duration, and nearby landmark..."
                className="w-full p-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-2)] text-sm"
              />
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={toggleVoiceRecording}
                className={`min-h-10 px-3.5 rounded-xl text-xs font-semibold inline-flex items-center gap-2 cursor-pointer ${
                  recording ? 'bg-[var(--status-danger)] text-white' : 'border border-[var(--border-subtle)] bg-[var(--surface-2)]'
                }`}
              >
                {recording ? <Square className="w-3.5 h-3.5" /> : <Mic className="w-3.5 h-3.5" />}
                {recording ? t('wizard.voice_stop') : t('wizard.voice_record')}
              </button>
              {voiceTranscript && <span className="text-xs text-[var(--accent-primary)]">{voiceTranscript}</span>}
            </div>
          </div>
        )}

        {step === 3 && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-[var(--text-secondary)]">{t('wizard.pick_map')}</span>
              <button
                type="button"
                onClick={handleUseGps}
                className="min-h-9 px-3 rounded-xl bg-[var(--status-info-bg)] text-[var(--status-info)] text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
              >
                <LocateFixed className="w-3.5 h-3.5" />
                {t('wizard.use_gps')}
              </button>
            </div>

            <div className="flex flex-wrap gap-2">
              <input
                type="text"
                value={addressQuery}
                onChange={(e) => setAddressQuery(e.target.value)}
                placeholder="Search landmark or street (Nominatim)..."
                className="flex-1 min-h-9 px-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-2)] text-xs"
              />
              <button
                type="button"
                onClick={async () => {
                  if (!addressQuery.trim()) return;
                  try {
                    const r = await fetch(
                      `https://nominatim.openstreetmap.org/search?format=json&limit=4&q=${encodeURIComponent(addressQuery.trim())}`
                    );
                    if (r.ok) {
                      setAddressResults((await r.json()) as Array<{ display_name: string; lat: string; lon: string }>);
                    }
                  } catch {
                    // offline fallback
                  }
                }}
                className="min-h-9 px-3 rounded-xl bg-[var(--surface-2)] border border-[var(--border-subtle)] text-xs font-semibold cursor-pointer"
              >
                {t('wizard.search_address')}
              </button>
            </div>
            {addressResults.length > 0 && (
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-1)] divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                {addressResults.map((item, idx) => (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => {
                      setLat(Number(Number(item.lat).toFixed(6)));
                      setLng(Number(Number(item.lon).toFixed(6)));
                      setAddress(item.display_name.slice(0, 120));
                      setAddressResults([]);
                    }}
                    className="w-full text-left px-3 py-2 hover:bg-[var(--status-info-bg)] dark:hover:bg-sky-950/30 cursor-pointer"
                  >
                    {item.display_name}
                  </button>
                ))}
              </div>
            )}

            <LeafletMap
              center={[lat, lng]}
              interactivePin
              onPickLocation={(newLat, newLng) => {
                setLat(newLat);
                setLng(newLng);
              }}
              className="h-56 w-full rounded-xl"
            />

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <input
                type="text"
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                placeholder={t('wizard.address')}
                className="sm:col-span-2 min-h-10 px-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-2)] text-sm"
              />
              <div className="min-h-10 px-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-2)] text-xs font-mono-tabular flex items-center">
                {lat.toFixed(4)}, {lng.toFixed(4)}
              </div>
            </div>

            {/* Duplicate Detection Prompt */}
            {duplicates.length > 0 && (
              <div className="rounded-xl border border-[var(--status-warning)]/60 bg-[var(--status-warning-bg)] p-3 space-y-2">
                <div className="text-xs font-bold text-[var(--status-warning)] flex items-center gap-1.5">
                  <AlertTriangle className="w-4 h-4 text-[var(--status-warning)]" />
                  {t('wizard.duplicate_warn')}
                </div>
                {duplicates.slice(0, 2).map((dup) => (
                  <div key={dup.id} className="flex items-center justify-between gap-2 text-xs bg-[var(--surface-1)] p-2 rounded-lg">
                    <span className="truncate">
                      <strong className="font-mono-tabular">{dup.ticket_id}</strong> · {dup.title} ({dup.distanceMeters}m)
                    </span>
                    <button
                      type="button"
                      onClick={() => onFiled(dup.id)}
                      className="px-2.5 py-1 rounded-lg bg-[var(--accent-primary)] text-white font-semibold shrink-0 cursor-pointer"
                    >
                      {t('complaints.track_btn')}
                    </button>
                  </div>
                ))}
              </div>
            )}

            {/* Photo Upload (EXIF-stripped) */}
            <div className="space-y-2">
              <div className="text-xs font-semibold text-[var(--text-muted)]">{t('wizard.photos_label')}</div>
              <div className="flex flex-wrap items-center gap-2.5">
                {images.length < 5 && (
                  <label className="min-h-11 px-4 rounded-xl border border-dashed border-[var(--border-strong)] hover:bg-[var(--surface-2)] dark:hover:bg-slate-800 text-xs font-semibold inline-flex items-center gap-2 cursor-pointer">
                    <Camera className="w-4 h-4" />
                    <Upload className="w-3.5 h-3.5" />
                    <span>{images.length}/5</span>
                    <input type="file" accept="image/*" multiple onChange={handlePhotoUpload} className="hidden" />
                  </label>
                )}
                {images.map((src, idx) => (
                  <div key={idx} className="relative w-16 h-16 rounded-xl overflow-hidden border border-[var(--border-subtle)]">
                    <img src={src} alt="" className="w-full h-full object-cover" />
                    <button
                      type="button"
                      onClick={() => setImages((prev) => prev.filter((_, i) => i !== idx))}
                      className="absolute top-0.5 right-0.5 p-1 rounded-md bg-[var(--bg-canvas)]/75 text-white cursor-pointer"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

        {step === 4 && (
          <div className="space-y-4">
            <div className="rounded-xl bg-[var(--surface-2)] p-4 space-y-2 text-sm">
              <div className="text-xs text-[var(--text-muted)]">
                {activeCategory ? t(activeCategory.name_key) : ''} · {subcategory}
              </div>
              <div className="font-bold text-base">{title || '—'}</div>
              <div className="text-[var(--text-secondary)]">{description || '—'}</div>
              <div className="text-xs font-mono-tabular text-[var(--text-muted)]">
                {address} ({lat.toFixed(4)}, {lng.toFixed(4)})
              </div>
            </div>

            <label className="flex items-center gap-2.5 text-sm cursor-pointer">
              <input
                type="checkbox"
                checked={isAnonymous}
                onChange={(e) => setIsAnonymous(e.target.checked)}
                className="w-4 h-4 rounded"
              />
              <span>{t('wizard.anonymous')}</span>
            </label>
          </div>
        )}

        {/* Navigation Footer */}
        <div className="pt-3 border-t border-[var(--border-subtle)] flex items-center justify-between">
          <button
            type="button"
            disabled={step === 1}
            onClick={() => setStep((s) => (s > 1 ? ((s - 1) as 1 | 2 | 3 | 4) : s))}
            className="min-h-11 px-4 rounded-xl border border-[var(--border-subtle)] text-sm font-semibold disabled:opacity-40 cursor-pointer"
          >
            {t('wizard.back')}
          </button>

          {step < 4 ? (
            <button
              type="button"
              onClick={() => setStep((s) => (s < 4 ? ((s + 1) as 1 | 2 | 3 | 4) : s))}
              className="min-h-11 px-5 rounded-xl bg-[var(--accent-primary)] hover:bg-[var(--accent-hover)] text-white text-sm font-semibold cursor-pointer"
            >
              {t('wizard.next')}
            </button>
          ) : (
            <button
              type="button"
              disabled={submitting}
              onClick={() => handleSubmit()}
              className="min-h-11 px-5 rounded-xl bg-[var(--accent-primary)] hover:bg-[var(--accent-primary)] disabled:opacity-50 text-white text-sm font-semibold inline-flex items-center gap-2 cursor-pointer"
            >
              <CheckCircle2 className="w-4 h-4" />
              {t('wizard.submit')}
            </button>
          )}
        </div>
      </div>

      {/* Offline Saved Drafts */}
      {drafts.length > 0 && (
        <div className="surface-card p-4 space-y-2">
          <div className="text-xs font-bold uppercase tracking-wider text-[var(--text-muted)]">
            {t('wizard.save_draft')} ({drafts.length})
          </div>
          {drafts.map((d) => (
            <div key={d.id} className="flex items-center justify-between gap-2 text-xs py-1.5 border-t border-[var(--border-subtle)]">
              <span className="truncate font-medium">{d.title}</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setCategoryId(d.categoryId);
                    setTitle(d.title);
                    setDescription(d.description);
                    setLat(d.lat);
                    setLng(d.lng);
                    setAddress(d.address);
                    setStep(4);
                  }}
                  className="px-2.5 py-1 rounded-lg bg-[var(--accent-primary)] text-white font-semibold cursor-pointer"
                >
                  {t('wizard.submit')}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    removeOfflineDraft(d.id);
                    setDrafts(getOfflineDrafts());
                  }}
                  className="p-1 text-[var(--status-danger)] cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
