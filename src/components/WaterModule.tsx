import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  Download,
  Droplets,
  Flame,
  Layers,
  LocateFixed,
  Navigation,
  Route,
  Sparkles,
  Sprout,
  Truck,
} from 'lucide-react';
import { apiFetch, apiUrl, connectChannelWebSocket } from '../lib/api';
import type { CrisisZone, SavedAddress, TankerOrder, User } from '../lib/types';
import { useI18n } from '../i18n';
import { LeafletMap } from './LeafletMap';

interface WaterModuleProps {
  user: User | null;
  onRequireAuth: () => void;
  onNotify: (msg: string) => void;
  prefillTanker?: { quantityLitres?: number; urgency?: 'normal' | 'urgent' | 'emergency' } | null;
}

interface TankerTrip {
  id: string;
  trip_code: string;
  tanker_id: string;
  registration_no: string;
  driver_name: string;
  capacity_litres: number;
  total_litres: number;
  is_batched: number;
  stops_count: number;
  estimated_distance_km: number;
  status: string;
  current_lat: number;
  current_lng: number;
}

interface BatchResult {
  trips: Array<{
    tankerId: string;
    tankerRegistration: string;
    tankerCapacity: number;
    totalLitres: number;
    isBatched: boolean;
    estimatedDistanceKm: number;
    routeStops: Array<{
      orderId: string;
      orderCode: string;
      stopSequence: number;
      etaMinutes: number;
      address: string;
    }>;
  }>;
  individualTripsBefore: number;
  tripsAfter: number;
  tripsSaved: number;
  litresDelivered: number;
  litresSavedEquivalent: number;
  capacityUtilizationPct: number;
}

const WCI_COLORS: Record<string, string> = {
  safe: '#16A34A',
  watch: '#EAB308',
  high: '#EA580C',
  critical: '#DC2626',
};

export const WaterModule: React.FC<WaterModuleProps> = ({
  user,
  onRequireAuth,
  onNotify,
  prefillTanker,
}) => {
  const { t, formatNumber } = useI18n();
  const [subTab, setSubTab] = useState<'order' | 'track' | 'batch' | 'crisis' | 'driver'>('order');

  const [orders, setOrders] = useState<TankerOrder[]>([]);
  const [trips, setTrips] = useState<TankerTrip[]>([]);
  const [zones, setZones] = useState<CrisisZone[]>([]);
  const [selectedZone, setSelectedZone] = useState<CrisisZone | null>(null);
  const [wciHistory, setWciHistory] = useState<Array<{ ward_id: string; wci: number; level: string; recorded_at: string }>>([]);
  const [showHeatmap, setShowHeatmap] = useState(false);
  const [showAgri, setShowAgri] = useState(false);
  const [orderStep, setOrderStep] = useState<1 | 2 | 3>(1);
  const [crisisSheetOpen, setCrisisSheetOpen] = useState(false);
  const [quoteIdx, setQuoteIdx] = useState(0);

  const WATER_QUOTES = [
    'Save every drop today, so tomorrow never runs dry.',
    'Jal Hai To Kal Hai — pooling nearby tankers saves thousands of litres.',
    'A single dripping tap can waste over 15,000 litres of clean water a year.',
    'Conserving groundwater in our wards protects every household.',
  ];

  // Order state
  const [quantityLitres, setQuantityLitres] = useState(5000);
  const [purpose, setPurpose] = useState('drinking');
  const [urgency, setUrgency] = useState<'normal' | 'urgent' | 'emergency'>('normal');
  const [preferredSlot, setPreferredSlot] = useState('Morning 07:00-09:00');
  const [lat, setLat] = useState(22.7321);
  const [lng, setLng] = useState(75.9012);
  const [address, setAddress] = useState('House 44, Khajrana Main Lane, Indore');
  const [landmark, setLandmark] = useState('Near Khajrana Mandir Gate');
  const [floorNotes, setFloorNotes] = useState('');
  const [paymentMode, setPaymentMode] = useState<'free_municipal' | 'subsidized' | 'paid_stub'>('free_municipal');

  // Track & verify state
  const [activeOrderId, setActiveOrderId] = useState<string>('');
  const [otpInput, setOtpInput] = useState<Record<string, string>>({});
  const [deliveryPhotos, setDeliveryPhotos] = useState<Record<string, string>>({});
  const [batchResult, setBatchResult] = useState<BatchResult | null>(null);

  const savedAddresses: SavedAddress[] = useMemo(() => {
    if (!user?.saved_addresses_json) return [];
    try {
      return JSON.parse(user.saved_addresses_json);
    } catch {
      return [];
    }
  }, [user]);

  useEffect(() => {
    if (prefillTanker?.quantityLitres) setQuantityLitres(prefillTanker.quantityLitres);
    if (prefillTanker?.urgency) setUrgency(prefillTanker.urgency);
  }, [prefillTanker]);

  const canRunBatch = Boolean(
    user && user.account_state === 'approved' && ['dept_officer', 'admin', 'super_admin'].includes(user.role)
  );
  const canStepDriver = Boolean(
    user && user.account_state === 'approved' && ['worker', 'dept_officer', 'admin', 'super_admin'].includes(user.role)
  );

  const loadWaterData = useCallback(async () => {
    try {
      const zoneRes = await apiFetch<{ zones: CrisisZone[] }>('/water/crisis-zones');
      setZones(zoneRes.zones);
      if (!selectedZone && zoneRes.zones.length) {
        setSelectedZone(zoneRes.zones[0]);
      }
      apiFetch<{ history: Array<{ ward_id: string; wci: number; level: string; recorded_at: string }> }>('/water/wci-history')
        .then((h) => setWciHistory(h.history || []))
        .catch(() => {});

      if (!user) {
        setOrders([]);
        setTrips([]);
        return;
      }

      const ordRes = await apiFetch<{ orders: TankerOrder[]; trips: TankerTrip[] }>('/water/orders');
      setOrders(ordRes.orders);
      setTrips(ordRes.trips);
      if (!activeOrderId && ordRes.orders.length) {
        setActiveOrderId(ordRes.orders[0].id);
      }
    } catch {
      // ignore initial
    }
  }, [activeOrderId, selectedZone, user]);

  useEffect(() => {
    loadWaterData();
  }, [loadWaterData]);

  useEffect(() => {
    if (!user || !activeOrderId) return;
    return connectChannelWebSocket('tanker', activeOrderId, () => {
      loadWaterData();
    });
  }, [activeOrderId, loadWaterData, user]);

  const handlePlaceOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) {
      onRequireAuth();
      return;
    }
    if (user.account_state === 'pending_verification') {
      onNotify(t('auth.kyc_pending_banner'));
      onRequireAuth();
      return;
    }
    try {
      const res = await apiFetch<{ order: TankerOrder }>('/water/orders', {
        method: 'POST',
        body: JSON.stringify({
          quantityLitres,
          purpose,
          urgency,
          preferredSlot,
          lat,
          lng,
          address,
          landmark,
          floorNotes,
          paymentMode,
        }),
      });
      onNotify(`${res.order.order_code} · OTP ${res.order.delivery_otp}`);
      setActiveOrderId(res.order.id);
      setSubTab('track');
      await loadWaterData();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : t('common.error_generic'));
    }
  };

  const handleRunBatch = async () => {
    try {
      const res = await apiFetch<{ batchResult: BatchResult }>('/water/run-batch', { method: 'POST' });
      setBatchResult(res.batchResult);
      onNotify(`${t('water.trips_saved')}: ${res.batchResult.tripsSaved}`);
      await loadWaterData();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : t('common.error_generic'));
    }
  };

  const handleDriverStep = async (orderId: string) => {
    try {
      const res = await apiFetch<{ etaMinutes: number; distanceMeters: number }>('/water/driver-step', {
        method: 'POST',
        body: JSON.stringify({ orderId }),
      });
      onNotify(`GPS updated · ${res.distanceMeters}m · ETA ${res.etaMinutes}m`);
      await loadWaterData();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : t('common.error_generic'));
    }
  };

  const handleVerifyDelivery = async (orderId: string) => {
    const val = (otpInput[orderId] || '').trim();
    const isQr = val.toUpperCase().startsWith('QR-');
    try {
      await apiFetch('/water/deliver-confirm', {
        method: 'POST',
        body: JSON.stringify({
          orderId,
          otp: isQr ? undefined : val,
          qrToken: isQr ? val : undefined,
          proofPhotoUrl: deliveryPhotos[orderId],
        }),
      });
      onNotify(t('water.verify_delivery'));
      await loadWaterData();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : t('common.error_generic'));
    }
  };

  const trackedOrder = orders.find((o) => o.id === activeOrderId) || orders[0];

  const crisisPolygons = useMemo(
    () =>
      zones.map((z) => ({
        id: z.id,
        label: `${z.name} · WCI ${z.wci} (${z.level.toUpperCase()})`,
        points: JSON.parse(z.polygon_json) as Array<{ lat: number; lng: number }>,
        fillColor: WCI_COLORS[z.level] || '#0284C7',
        fillOpacity: selectedZone?.id === z.id ? 0.55 : 0.3,
        onClick: () => setSelectedZone(z),
      })),
    [zones, selectedZone]
  );

  return (
    <div className="space-y-4 pb-6">
      {/* Animated Water Importance Hero with Dual Waves, Bubbles & Quotes */}
      <div className="relative rounded-xl bg-[#0B5C8A] text-white border border-[#72B9F5]/40 overflow-hidden p-4 sm:p-5">
        <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden="true">
          {Array.from({ length: 8 }).map((_, i) => (
            <span
              key={i}
              className="water-bubble"
              style={{
                left: `${(i * 12 + 6) % 92}%`,
                width: `${8 + (i % 3) * 4}px`,
                height: `${8 + (i % 3) * 4}px`,
                animationDelay: `${i * 0.45}s`,
              }}
            />
          ))}
          <svg
            viewBox="0 0 1200 120"
            preserveAspectRatio="none"
            className="absolute bottom-0 left-0 w-[200%] h-12 opacity-25 water-wave-slow"
          >
            <path d="M0,60 C150,110 350,10 600,60 C850,110 1050,10 1200,60 L1200,120 L0,120 Z" fill="#FFFFFF" />
          </svg>
          <svg
            viewBox="0 0 1200 120"
            preserveAspectRatio="none"
            className="absolute bottom-0 left-0 w-[200%] h-9 opacity-20 water-wave-fast"
          >
            <path d="M0,50 C200,10 400,100 600,50 C800,0 1000,100 1200,50 L1200,120 L0,120 Z" fill="#72B9F5" />
          </svg>
        </div>

        <div className="relative z-10 flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1 max-w-2xl">
            <div className="text-[11px] font-bold uppercase tracking-wider text-[#BAE6FD]">
              Every Drop Counts
            </div>
            <p className="text-sm sm:text-base font-bold leading-snug">
              &ldquo;{WATER_QUOTES[quoteIdx]}&rdquo;
            </p>
          </div>
          <button
            type="button"
            onClick={() => setQuoteIdx((i) => (i + 1) % WATER_QUOTES.length)}
            className="shrink-0 min-h-9 px-3 rounded-lg bg-[var(--surface-1)]/15 hover:bg-[var(--surface-1)]/25 border border-[var(--surface-1)]/25 text-xs font-bold cursor-pointer"
          >
            Next Quote
          </button>
        </div>
      </div>

      <div className="surface-card p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="text-lg font-bold tracking-tight flex items-center gap-2">
            <Droplets className="w-5 h-5 text-[var(--status-info)]" />
            {t('water.title')}
          </h1>
        </div>

        <div className="grid grid-cols-2 lg:grid-cols-5 gap-2">
          {(
            [
              { id: 'order', key: 'water.tab_order', icon: Droplets },
              { id: 'track', key: 'water.tab_track', icon: Truck },
              { id: 'batch', key: 'water.tab_batch', icon: Route },
              { id: 'crisis', key: 'water.tab_crisis', icon: Layers },
              ...(canStepDriver ? [{ id: 'driver', key: 'water.tab_driver', icon: Navigation }] : []),
            ] as const
          ).map((tab) => {
            const Icon = tab.icon;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setSubTab(tab.id as 'order' | 'track' | 'batch' | 'crisis' | 'driver')}
                className={`min-h-11 px-3 rounded-xl text-xs font-bold flex items-center gap-2 cursor-pointer ${
                  subTab === tab.id
                    ? 'bg-[#0B79B8] border-b-4 border-[#075380] text-white'
                    : 'bg-[var(--ns-bg-elevated)] border-2 border-[var(--ns-border-solid)]'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span className="truncate">{t(tab.key)}</span>
              </button>
            );
          })}
        </div>
      </div>

      {subTab === 'order' && (
        <form
          onSubmit={handlePlaceOrder}
          className="surface-card grid grid-cols-1 lg:grid-cols-12 gap-4 p-4 sm:p-5"
        >
          <div className="lg:col-span-6 space-y-3.5">
            {/* 3-Step Order Progress */}
            <div className="grid grid-cols-3 gap-2">
              {(
                [
                  { step: 1 as const, label: '1. Quantity' },
                  { step: 2 as const, label: '2. Location' },
                  { step: 3 as const, label: '3. Confirm' },
                ] as const
              ).map((s) => (
                <button
                  key={s.step}
                  type="button"
                  onClick={() => setOrderStep(s.step)}
                  className={`min-h-9 px-2 rounded-lg text-xs font-bold border-2 cursor-pointer ${
                    orderStep === s.step
                      ? 'bg-[#0B79B8] border-[#075380] text-white'
                      : 'bg-[var(--ns-bg-elevated)] border-[var(--ns-border-solid)]'
                  }`}
                >
                  {s.label}
                </button>
              ))}
            </div>
            {savedAddresses.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-xs font-semibold text-[var(--text-muted)]">{t('water.saved_addr')}</div>
                <div className="flex flex-wrap gap-2">
                  {savedAddresses.map((sa) => (
                    <button
                      key={sa.id}
                      type="button"
                      onClick={() => {
                        setAddress(sa.address);
                        setLat(sa.lat);
                        setLng(sa.lng);
                        if (sa.landmark) setLandmark(sa.landmark);
                      }}
                      className="min-h-9 px-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-2)] text-xs font-semibold cursor-pointer"
                    >
                      {sa.label}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="grid grid-cols-3 gap-2">
              {[1000, 5000, 10000].map((cap) => (
                <button
                  key={cap}
                  type="button"
                  onClick={() => setQuantityLitres(cap)}
                  className={`min-h-11 rounded-xl border text-xs font-bold font-mono-tabular cursor-pointer ${
                    quantityLitres === cap
                      ? 'bg-[var(--accent-primary)] text-white border-sky-600'
                      : 'border-[var(--border-subtle)] bg-[var(--surface-2)]'
                  }`}
                >
                  {formatNumber(cap)} L
                </button>
              ))}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="text-xs font-semibold text-[var(--text-muted)]">{t('water.purpose')}</label>
                <select
                  value={purpose}
                  onChange={(e) => setPurpose(e.target.value)}
                  className="mt-1 w-full min-h-10 px-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-2)] text-sm"
                >
                  <option value="drinking">Drinking</option>
                  <option value="household">Household</option>
                  <option value="agriculture">Agriculture</option>
                  <option value="medical">Medical / Event</option>
                </select>
              </div>
              <div>
                <label className="text-xs font-semibold text-[var(--text-muted)]">{t('water.urgency')}</label>
                <select
                  value={urgency}
                  onChange={(e) => setUrgency(e.target.value as 'normal' | 'urgent' | 'emergency')}
                  className="mt-1 w-full min-h-10 px-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-2)] text-sm"
                >
                  <option value="normal">Normal</option>
                  <option value="urgent">Urgent</option>
                  <option value="emergency">Emergency</option>
                </select>
              </div>
            </div>

            <div>
              <label className="text-xs font-semibold text-[var(--text-muted)]">{t('water.slot')}</label>
              <select
                value={preferredSlot}
                onChange={(e) => setPreferredSlot(e.target.value)}
                className="mt-1 w-full min-h-10 px-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-2)] text-sm"
              >
                <option value="Morning 07:00-09:00">Morning 07:00-09:00</option>
                <option value="Midday 12:00-14:00">Midday 12:00-14:00</option>
                <option value="Evening 17:00-19:00">Evening 17:00-19:00</option>
              </select>
            </div>

            <input
              type="text"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              placeholder={t('wizard.address')}
              className="w-full min-h-10 px-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-2)] text-sm"
            />
            <input
              type="text"
              value={landmark}
              onChange={(e) => setLandmark(e.target.value)}
              placeholder={t('water.landmark')}
              className="w-full min-h-10 px-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-2)] text-sm"
            />
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <input
                type="text"
                value={floorNotes}
                onChange={(e) => setFloorNotes(e.target.value)}
                placeholder="Floor / Flat / Sump Notes"
                className="min-h-10 px-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-2)] text-sm"
              />
              <select
                value={paymentMode}
                onChange={(e) => setPaymentMode(e.target.value as 'free_municipal' | 'subsidized' | 'paid_stub')}
                className="min-h-10 px-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-2)] text-sm"
              >
                <option value="free_municipal">Municipal Free (Crisis Ward)</option>
                <option value="subsidized">Subsidized Municipal</option>
                <option value="paid_stub">Paid Priority (UPI Stub)</option>
              </select>
            </div>

            <div className="flex gap-2">
              {orderStep < 3 && (
                <button
                  type="button"
                  onClick={() => setOrderStep((s) => (s === 1 ? 2 : 3))}
                  className="flex-1 btn-game bg-[#0B79B8] border-[#075380] text-white text-sm"
                >
                  Next Step →
                </button>
              )}
              <button
                type="submit"
                className={`${orderStep < 3 ? 'px-4' : 'w-full'} btn-game bg-[#2F8F5B] border-[#1D5E3B] text-white text-sm`}
              >
                <CheckCircle2 className="w-4 h-4" />
                {t('water.place_order')}
              </button>
            </div>
          </div>

          <div className="lg:col-span-6 space-y-2">
            <div className="flex items-center justify-between text-xs text-[var(--text-muted)]">
              <span>{t('wizard.pick_map')}</span>
              <button
                type="button"
                onClick={() =>
                  navigator.geolocation?.getCurrentPosition((p) => {
                    setLat(Number(p.coords.latitude.toFixed(6)));
                    setLng(Number(p.coords.longitude.toFixed(6)));
                  })
                }
                className="text-[var(--status-info)] font-semibold inline-flex items-center gap-1 cursor-pointer"
              >
                <LocateFixed className="w-3.5 h-3.5" />
                {t('wizard.use_gps')}
              </button>
            </div>
            <LeafletMap
              center={[lat, lng]}
              interactivePin
              onPickLocation={(nLat, nLng) => {
                setLat(nLat);
                setLng(nLng);
              }}
              className="h-72 w-full rounded-xl"
            />
          </div>
        </form>
      )}

      {subTab === 'driver' && canStepDriver && (
        <div className="surface-card p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-bold flex items-center gap-2">
              <Navigation className="w-4 h-4 text-[var(--status-info)]" />
              {t('water.tab_driver')}
            </h2>
            <span className="text-xs text-[var(--text-muted)]">{trips.length} active trips</span>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {orders
              .filter((o) => o.status !== 'confirmed_by_citizen')
              .map((ord) => (
                <div key={ord.id} className="rounded-xl border border-[var(--border-subtle)] dark:border-[var(--surface-1)]/10 p-3 space-y-2 bg-[var(--surface-1)] dark:bg-[#0f1624]">
                  <div className="flex items-center justify-between text-xs font-bold">
                    <span className="font-mono-tabular text-[var(--status-info)]">
                      {ord.order_code} · Stop #{ord.stop_sequence || 1}
                    </span>
                    <span className="uppercase">{ord.status}</span>
                  </div>
                  <div className="text-sm font-semibold">{ord.address}</div>
                  <div className="flex flex-wrap gap-2 pt-1">
                    {ord.trip_id && (
                      <button
                        type="button"
                        onClick={() => handleDriverStep(ord.id)}
                        className="min-h-9 px-3 rounded-lg bg-[var(--accent-primary)] text-white text-xs font-semibold cursor-pointer"
                      >
                        {t('water.simulate_step')}
                      </button>
                    )}
                    <input
                      type="text"
                      value={otpInput[ord.id] || ''}
                      onChange={(e) => setOtpInput((prev) => ({ ...prev, [ord.id]: e.target.value }))}
                      placeholder="OTP / QR-..."
                      className="w-32 min-h-9 px-2.5 rounded-lg border border-[var(--border-subtle)] dark:border-[var(--surface-1)]/10 bg-[var(--surface-2)] dark:bg-[var(--surface-2)] text-xs font-mono-tabular"
                    />
                    <button
                      type="button"
                      onClick={() => handleVerifyDelivery(ord.id)}
                      className="min-h-9 px-3 rounded-lg bg-[var(--status-success)] text-white text-xs font-semibold cursor-pointer"
                    >
                      {t('water.verify_delivery')}
                    </button>
                  </div>
                </div>
              ))}
          </div>
        </div>
      )}

      {subTab === 'track' && !user && (
        <div className="surface-card p-6 text-center space-y-3">
          <p className="text-sm font-medium text-[var(--text-secondary)]">{t('water.signin_to_track')}</p>
          <button
            type="button"
            onClick={onRequireAuth}
            className="min-h-10 px-4 rounded-xl bg-[var(--accent-primary)] hover:bg-[var(--accent-hover)] text-white text-xs font-semibold cursor-pointer"
          >
            {t('topbar.signin')}
          </button>
        </div>
      )}

      {subTab === 'track' && user && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          <div className="lg:col-span-6 space-y-3">
            {orders.map((ord) => (
              <div
                key={ord.id}
                onClick={() => setActiveOrderId(ord.id)}
                className={`rounded-2xl border p-4 space-y-2.5 cursor-pointer transition ${
                  trackedOrder?.id === ord.id
                    ? 'border-sky-500 bg-[var(--status-info-bg)]/40'
                    : 'border-[var(--border-subtle)] dark:border-[var(--surface-1)]/[0.08] bg-[var(--surface-1)] dark:bg-[#0f1624]'
                }`}
              >
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-mono-tabular font-bold text-[var(--status-info)]">
                    {ord.order_code} · {formatNumber(ord.quantity_litres)}L
                  </span>
                  <span className="font-semibold uppercase text-[var(--text-secondary)]">{ord.status}</span>
                </div>
                <div className="text-sm font-semibold">{ord.address}</div>
                <div className="text-xs text-[var(--text-muted)] flex flex-wrap gap-x-2">
                  <span>{ord.ward_name}</span>
                  <span>·</span>
                  <span className="font-mono-tabular">OTP: {ord.delivery_otp}</span>
                  {ord.delivery_qr_token ? (
                    <>
                      <span>·</span>
                      <span className="font-mono-tabular text-[11px] text-[var(--status-info)]">
                        QR: {ord.delivery_qr_token}
                      </span>
                    </>
                  ) : null}
                  {ord.trip_code && (
                    <>
                      <span>·</span>
                      <span className="font-mono-tabular">{ord.trip_code}</span>
                    </>
                  )}
                  {ord.eta_minutes ? (
                    <>
                      <span>·</span>
                      <span className="font-mono-tabular">ETA {ord.eta_minutes}m</span>
                    </>
                  ) : null}
                </div>

                {ord.status !== 'confirmed_by_citizen' && (
                  <div className="pt-2 border-t border-[var(--border-subtle)] dark:border-[var(--surface-1)]/[0.06] flex flex-wrap items-center gap-2">
                    {ord.trip_id && canStepDriver && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleDriverStep(ord.id);
                        }}
                        className="min-h-9 px-3 rounded-lg bg-[var(--surface-2)] dark:bg-[var(--surface-2)] text-xs font-semibold inline-flex items-center gap-1 cursor-pointer"
                      >
                        <Navigation className="w-3.5 h-3.5 text-[var(--status-info)]" />
                        {t('water.simulate_step')}
                      </button>
                    )}
                    <input
                      type="text"
                      value={otpInput[ord.id] || ''}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => setOtpInput((prev) => ({ ...prev, [ord.id]: e.target.value }))}
                      placeholder="OTP / QR-..."
                      className="w-36 min-h-9 px-2.5 rounded-lg border border-[var(--border-subtle)] dark:border-[var(--surface-1)]/10 bg-[var(--surface-1)] dark:bg-[var(--surface-2)] text-xs font-mono-tabular"
                    />
                    <label
                      onClick={(e) => e.stopPropagation()}
                      className="min-h-9 px-2.5 rounded-lg border border-[var(--border-subtle)] dark:border-[var(--surface-1)]/10 bg-[var(--surface-2)] dark:bg-[var(--surface-2)] text-xs font-semibold inline-flex items-center gap-1 cursor-pointer"
                    >
                      {deliveryPhotos[ord.id] ? 'Photo Ready' : 'Photo'}
                      <input
                        type="file"
                        accept="image/*"
                        capture="environment"
                        className="hidden"
                        onChange={(e) => {
                          const file = e.target.files?.[0];
                          if (!file) return;
                          const reader = new FileReader();
                          reader.onload = () => {
                            if (typeof reader.result === 'string') {
                              setDeliveryPhotos((p) => ({ ...p, [ord.id]: reader.result as string }));
                            }
                          };
                          reader.readAsDataURL(file);
                        }}
                      />
                    </label>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleVerifyDelivery(ord.id);
                      }}
                      className="min-h-9 px-3 rounded-lg bg-[var(--status-success)] text-white text-xs font-semibold cursor-pointer"
                    >
                      {t('water.verify_delivery')}
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>

          <div className="lg:col-span-6 surface-card p-4 space-y-3">
            <div className="text-sm font-bold">
              {trackedOrder ? `${trackedOrder.order_code} · ${trackedOrder.driver_name || 'Pending Batch'}` : t('water.tab_track')}
            </div>
            <LeafletMap
              center={[trackedOrder?.lat || 22.7196, trackedOrder?.lng || 75.8577]}
              markers={[
                ...(trackedOrder
                  ? [
                      {
                        id: 'dest',
                        lat: trackedOrder.lat,
                        lng: trackedOrder.lng,
                        label: `${trackedOrder.order_code} (${trackedOrder.address})`,
                        color: 'var(--accent-primary)',
                      },
                    ]
                  : []),
                ...(trackedOrder?.tanker_lat && trackedOrder?.tanker_lng
                  ? [
                      {
                        id: 'tanker',
                        lat: trackedOrder.tanker_lat,
                        lng: trackedOrder.tanker_lng,
                        label: `${trackedOrder.tanker_reg || 'Tanker'} · ETA ${trackedOrder.eta_minutes || 15}m`,
                        color: '#14B8A6',
                        radius: 10,
                      },
                    ]
                  : []),
              ]}
              polyline={
                trackedOrder?.tanker_lat && trackedOrder?.tanker_lng
                  ? [
                      [trackedOrder.tanker_lat, trackedOrder.tanker_lng],
                      [trackedOrder.lat, trackedOrder.lng],
                    ]
                  : undefined
              }
              className="h-80 w-full rounded-xl"
            />
          </div>
        </div>
      )}

      {subTab === 'batch' && (
        <div className="space-y-4">
          <div className="surface-card p-4 sm:p-5 flex flex-wrap items-center justify-between gap-4">
            <div>
              <h2 className="text-base font-bold flex items-center gap-2">
                <Sparkles className="w-4 h-4 text-[var(--accent-primary)]" />
                {t('water.tab_batch')}
              </h2>
              <p className="text-xs text-[var(--text-muted)]">500m radius · 2h slot cluster · capacity bin-packing</p>
            </div>
            {canRunBatch ? (
              <button
                type="button"
                onClick={handleRunBatch}
                className="min-h-11 px-4 rounded-xl bg-[var(--accent-primary)] hover:bg-[var(--accent-primary)] text-white text-sm font-semibold cursor-pointer"
              >
                {t('water.run_batch')}
              </button>
            ) : (
              <div className="text-xs font-medium text-[var(--status-warning)] bg-[var(--status-warning-bg)] border border-[var(--status-warning)] px-3 py-2 rounded-xl">
                {t('water.staff_dispatch_hint')}
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="surface-card p-4">
              <div className="text-xs text-[var(--text-muted)]">{t('water.trips_saved')}</div>
              <div className="mt-1 text-2xl font-bold tabular-nums text-[var(--status-success)]">
                {formatNumber(batchResult?.tripsSaved ?? Math.max(1, orders.filter((o) => o.batched_neighbors_count > 0).length - 1))}
              </div>
            </div>
            <div className="surface-card p-4">
              <div className="text-xs text-[var(--text-muted)]">{t('water.litres_saved')}</div>
              <div className="mt-1 text-2xl font-bold tabular-nums text-[var(--status-info)]">
                {formatNumber(batchResult?.litresSavedEquivalent ?? 8000)} L
              </div>
            </div>
            <div className="surface-card p-4">
              <div className="text-xs text-[var(--text-muted)]">{t('water.utilization')}</div>
              <div className="mt-1 text-2xl font-bold tabular-nums text-[var(--accent-primary)]">
                {formatNumber(batchResult?.capacityUtilizationPct ?? 88)}%
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {trips.map((tr) => (
              <div key={tr.id} className="surface-card p-4 space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-mono-tabular font-bold text-[var(--accent-primary)]">
                    {tr.trip_code} · {tr.registration_no}
                  </span>
                  <span className="uppercase font-semibold">{tr.status}</span>
                </div>
                <div className="text-sm font-semibold">{tr.driver_name}</div>
                <div className="text-xs text-[var(--text-muted)] font-mono-tabular">
                  {formatNumber(tr.total_litres)} / {formatNumber(tr.capacity_litres)} L · {tr.stops_count} stops · {tr.estimated_distance_km} km
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {subTab === 'crisis' && (
        <div className="space-y-4">
          <div className="surface-card p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-base font-bold">{t('water.wci_title')}</h2>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowHeatmap((v) => !v)}
                  className={`min-h-9 px-3 rounded-xl border text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer ${
                    showHeatmap ? 'bg-[var(--status-danger)] text-white border-rose-600' : 'border-[var(--border-subtle)]'
                  }`}
                >
                  <Flame className="w-3.5 h-3.5" />
                  {t('water.heatmap_toggle')}
                </button>
                <button
                  type="button"
                  onClick={() => setShowAgri((v) => !v)}
                  className={`min-h-9 px-3 rounded-xl border text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer ${
                    showAgri ? 'bg-[var(--status-success)] text-white border-emerald-600' : 'border-[var(--border-subtle)]'
                  }`}
                >
                  <Sprout className="w-3.5 h-3.5" />
                  {t('water.agri_toggle')}
                </button>
                <a
                  href={apiUrl('/water/crisis-zones/export.csv')}
                  className="min-h-9 px-3 rounded-xl bg-[var(--accent-primary)] text-white text-xs font-semibold inline-flex items-center gap-1.5"
                >
                  <Download className="w-3.5 h-3.5" />
                  {t('water.export_csv')}
                </a>
                <button
                  type="button"
                  onClick={() => window.print()}
                  className="min-h-9 px-3 rounded-xl border border-[var(--border-subtle)] text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  {t('water.export_pdf')}
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
              <div className="lg:col-span-7">
                <LeafletMap
                  center={[22.725, 75.865]}
                  zoom={12}
                  polygons={crisisPolygons}
                  heatmapCircles={
                    showHeatmap
                      ? zones.map((z) => ({
                          lat: z.center_lat,
                          lng: z.center_lng,
                          intensity: z.wci,
                          color: WCI_COLORS[z.level] || '#DC2626',
                        }))
                      : []
                  }
                  className="h-80 w-full rounded-xl"
                />
              </div>

              <div className="lg:col-span-5 space-y-3">
                {selectedZone && (
                  <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--surface-2)] p-4 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="font-bold text-base">{selectedZone.name}</span>
                      <span
                        className="font-mono-tabular font-bold text-sm px-2.5 py-0.5 rounded-lg text-white"
                        style={{ backgroundColor: WCI_COLORS[selectedZone.level] }}
                      >
                        WCI {selectedZone.wci}
                      </span>
                    </div>
                    <div className="text-xs text-[var(--text-secondary)]">{selectedZone.top_issue}</div>
                    <div className="grid grid-cols-2 gap-2 text-xs pt-1">
                      <div>30d Complaints: <strong className="tabular-nums">{selectedZone.complaints_30d}</strong></div>
                      <div>Tanker Demand: <strong className="tabular-nums">{selectedZone.tanker_demand_30d}</strong></div>
                      <div>Rainfall Deficit: <strong className="tabular-nums">{selectedZone.rainfall_deficit_pct}%</strong></div>
                      <div>GW Depth: <strong className="tabular-nums">{selectedZone.groundwater_depth_m}m</strong></div>
                    </div>

                    {showAgri && (
                      <div className="mt-2 pt-2 border-t border-[var(--border-subtle)] space-y-1 text-xs">
                        <div className="font-bold text-[var(--status-success)]">
                          {t('water.agri_toggle')}: {selectedZone.soil_status} ({selectedZone.soil_fertility_index}/100)
                        </div>
                        <div>
                          Moisture: <strong>{selectedZone.moisture_pct}%</strong> · GW: <strong>{selectedZone.groundwater_stage}</strong>
                        </div>
                        <div className="text-[11px] text-[var(--text-muted)]">
                          {selectedZone.agri_source} · {selectedZone.agri_measured_at}
                        </div>
                      </div>
                    )}
                    {wciHistory.filter((h) => h.ward_id === selectedZone.id).length > 0 && (
                      <div className="mt-2 pt-2 border-t border-[var(--border-subtle)] space-y-1 text-xs">
                        <div className="font-bold text-[var(--text-secondary)]">WCI Trend History</div>
                        <div className="flex flex-wrap gap-1.5">
                          {wciHistory
                            .filter((h) => h.ward_id === selectedZone.id)
                            .slice(0, 5)
                            .map((h, idx) => (
                              <span key={idx} className="px-2 py-0.5 rounded bg-[var(--surface-1)] border border-[var(--border-subtle)] font-mono-tabular text-[11px]">
                                {h.recorded_at.slice(0, 10)}: {h.wci}
                              </span>
                            ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold uppercase" style={{ color: 'var(--ns-text-muted)' }}>
                    Ranked Wards ({zones.length})
                  </span>
                  <button
                    type="button"
                    onClick={() => setCrisisSheetOpen(true)}
                    className="min-h-8 px-3 rounded-lg bg-[#0B79B8] text-white text-xs font-bold cursor-pointer"
                  >
                    Open Sheet
                  </button>
                </div>
                <div className="max-h-44 panel-scroll divide-y divide-[var(--ns-border-solid)] border-2 border-[var(--ns-border-solid)] rounded-xl">
                  {zones.map((z, idx) => (
                    <button
                      key={z.id}
                      type="button"
                      onClick={() => setSelectedZone(z)}
                      className="w-full px-3 py-2 flex items-center justify-between text-xs hover:bg-[var(--ns-bg-elevated)] text-left cursor-pointer"
                    >
                      <span className="font-bold truncate">#{idx + 1} {z.name}</span>
                      <span className="font-display font-bold" style={{ color: WCI_COLORS[z.level] }}>
                        {z.wci} · {z.level.toUpperCase()}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>

          {crisisSheetOpen && (
            <div className="fixed inset-0 z-50 bg-black/60 flex items-end justify-center" onClick={() => setCrisisSheetOpen(false)}>
              <div
                style={{ backgroundColor: 'var(--ns-bg-surface)', borderColor: 'var(--ns-border-solid)' }}
                className="w-full max-w-lg rounded-t-3xl border-t-2 p-4 space-y-3 max-h-[70dvh] flex flex-col"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="w-10 h-1 rounded-full bg-[var(--ns-border-solid)] mx-auto" />
                <div className="flex items-center justify-between">
                  <h3 className="font-display text-lg font-bold">Ranked Water Crisis Wards</h3>
                  <button type="button" onClick={() => setCrisisSheetOpen(false)} className="text-xs font-bold px-2.5 py-1 rounded-lg bg-[var(--ns-bg-elevated)] cursor-pointer">
                    Close
                  </button>
                </div>
                <div className="panel-scroll flex-1 divide-y divide-[var(--ns-border-solid)]">
                  {zones.map((z, idx) => (
                    <button
                      key={z.id}
                      type="button"
                      onClick={() => {
                        setSelectedZone(z);
                        setCrisisSheetOpen(false);
                      }}
                      className="w-full py-2.5 px-2 flex items-center justify-between text-sm text-left hover:bg-[var(--ns-bg-elevated)] cursor-pointer"
                    >
                      <span className="font-bold truncate">#{idx + 1} {z.name}</span>
                      <span className="font-display font-bold" style={{ color: WCI_COLORS[z.level] }}>
                        WCI {z.wci}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
