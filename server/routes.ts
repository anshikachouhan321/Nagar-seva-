import express, { type Request, type Response, type NextFunction } from 'express';
import crypto from 'node:crypto';
import { APP_CONFIG, SUPPORTED_LANGS, getSecretKey, isProductionEnv, resolveLanguage, type SupportedLang } from './config';
import { getDb, hoursFromNowIso, nowIso, uuid } from './db';
import { decryptPii, hashPassword, hashToken, maskPhone, signJwt, verifyJwt, verifyPassword } from './crypto';
import {
  AUTH_LEVEL_NAMES,
  AuthLevel,
  assertWorkerTaskAccess,
  canPerform,
  canTransitionComplaint,
  getPermissionsForUser,
  getUserAuthLevel,
  withTransaction,
  type Permission,
} from './authz';
import {
  batchWaterTankerOrders,
  computePriorityScore,
  computeWaterCrisisIndex,
  haversineMeters,
  optimizeTripWithOsrm,
  pointInPolygon,
  textSimilarity,
  validateClosureProof,
  type LatLng,
} from './geo';
import {
  compareBeforeAfterPhotos,
  describeComplaintWithAi,
  resolveLlmProvider,
  runCivicAgentChat,
  synthesizeSpeechWithAdapter,
  transcribeAudioWithAdapter,
  translateComplaintText,
} from './adapters/llmAdapter';
import { getWeatherAndAqi } from './adapters/weatherAdapter';
import { findNearbyCivicPlaces } from './adapters/mapsAdapter';
import {
  buildDigilockerAuthUrl,
  computeDocPurgeIso,
  processKycSubmission,
  resolveKycProvider,
  verifyDigilockerCallback,
} from './adapters/kycAdapter';
import {
  handleIvrDtmfStep,
  resolveSmsProvider,
  resolveTelephonyProvider,
  sendSmsAsync,
  setSmsOptOut,
  triggerOutboundVerificationCall,
  updateSmsDeliveryStatus,
  verifyWebhookSecurity,
} from './adapters/telephonySmsAdapter';
import { renderSmsTemplate } from './locales/smsTemplates';
import { authorizeWsChannel, issueWsTicket, type WsChannelType } from './ws';
import { createPresignedUploadTarget, persistMediaObject, validateComplaintImages, validateVoiceNote } from './adapters/storageAdapter';
import { ALL_JOB_NAMES, runNamedJob, type JobName } from './jobs/scheduler';
import { dispatchWorkerAssignmentNotifications, hasGmailCredentials } from './adapters/emailAdapter';
import { hasLiveGeminiCredentials } from './adapters/llmAdapter';

export interface AuthedUser {
  id: string;
  username: string;
  full_name: string;
  phone: string;
  role: 'citizen' | 'worker' | 'dept_officer' | 'admin' | 'super_admin';
  account_state: string;
  preferred_lang: SupportedLang;
  ward_id: string | null;
  department_id: string | null;
  strikes_count: number;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthedUser;
      lang?: SupportedLang;
      sessionId?: string;
      authLevel?: AuthLevel;
    }
  }
}

export type WsBroadcaster = (channel: string, payload: unknown) => void;

const REFRESH_COOKIE_NAME = 'nagarseva_refresh';
const ALLOWED_CONFIG_KEYS = new Set([
  'require_kyc_to_file',
  'proof_max_distance_meters',
  'proof_max_age_minutes',
  'max_tanker_litres_per_order',
  'strike_suspend_threshold',
  'maintenance_mode',
]);

function readAppConfigString(key: string, fallback: string): string {
  const db = getDb();
  const row = db.prepare('SELECT value FROM app_config WHERE key = ?').get(key) as { value: string } | undefined;
  return row ? row.value : fallback;
}

function logSecurityAudit(
  actorId: string | null,
  action: string,
  entityType: string,
  entityId: string | null,
  details: Record<string, unknown> = {}
) {
  try {
    const db = getDb();
    db.prepare('INSERT INTO audit_logs (id, actor_id, action, entity_type, entity_id, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      uuid(),
      actorId,
      action,
      entityType,
      entityId,
      JSON.stringify(details),
      nowIso()
    );
  } catch {
    // never crash request on audit write failure
  }
}

function parseCookies(req: Request): Record<string, string> {
  const raw = req.headers.cookie;
  if (!raw) return {};
  const out: Record<string, string> = {};
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function setRefreshCookie(res: Response, req: Request, refreshToken: string) {
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  const attrs = [
    `${REFRESH_COOKIE_NAME}=${encodeURIComponent(refreshToken)}`,
    'HttpOnly',
    'Path=/api/v1/auth',
    'Max-Age=2592000',
    isHttps ? 'SameSite=None; Secure' : 'SameSite=Lax',
  ];
  res.setHeader('Set-Cookie', attrs.join('; '));
}

function clearRefreshCookie(res: Response, req: Request) {
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  const attrs = [
    `${REFRESH_COOKIE_NAME}=`,
    'HttpOnly',
    'Path=/api/v1/auth',
    'Max-Age=0',
    isHttps ? 'SameSite=None; Secure' : 'SameSite=Lax',
  ];
  res.setHeader('Set-Cookie', attrs.join('; '));
}

function matchesAuthPortal(role: AuthedUser['role'], portal?: string): boolean {
  if (!portal) return true;
  if (portal === 'citizen') return role === 'citizen';
  if (portal === 'worker') return role === 'worker';
  if (portal === 'admin') return role === 'dept_officer' || role === 'admin' || role === 'super_admin';
  return false;
}

const phoneOtpBuckets = new Map<string, { count: number; resetAt: number }>();
function checkPhoneOtpCooldown(phone: string): { allowed: boolean; retryAfterSec?: number } {
  const now = Date.now();
  if (phoneOtpBuckets.size > 1000) {
    for (const [k, v] of phoneOtpBuckets.entries()) {
      if (v.resetAt < now) phoneOtpBuckets.delete(k);
    }
  }
  const key = phone.replace(/\D/g, '').slice(-10) || phone;
  const bucket = phoneOtpBuckets.get(key);
  if (!bucket || bucket.resetAt < now) {
    phoneOtpBuckets.set(key, { count: 1, resetAt: now + 5 * 60_000 });
    return { allowed: true };
  }
  if (bucket.count >= 5) {
    return { allowed: false, retryAfterSec: Math.ceil((bucket.resetAt - now) / 1000) };
  }
  bucket.count++;
  return { allowed: true };
}

function requireVerifiedWebhook(req: Request, res: Response, next: NextFunction) {
  const rawBody = (req as Request & { rawBody?: string }).rawBody ?? JSON.stringify(req.body || {});
  const enforceHeader = String(req.headers['x-webhook-enforce'] || '').toLowerCase() === 'true';
  const result = verifyWebhookSecurity({
    headers: req.headers,
    rawBody,
    fullUrl: `${req.protocol}://${req.get('host')}${req.originalUrl}`,
    formParams: req.body && typeof req.body === 'object' ? (req.body as Record<string, string>) : undefined,
    enforceAlways: enforceHeader,
  });
  if (!result.ok) {
    logSecurityAudit(null, 'webhook_auth_denied', 'webhook', req.path, { reason: result.reason });
    return res.status(result.statusCode).json({ error: result.reason || 'webhook_unauthorized' });
  }
  next();
}

function sanitizeComplaintRecord(row: Record<string, unknown>, viewer?: AuthedUser): Record<string, unknown> {
  const isStaff = Boolean(viewer && ['dept_officer', 'admin', 'super_admin'].includes(viewer.role) && viewer.account_state === 'approved');
  const isOwner = Boolean(viewer && String(row.citizen_id) === viewer.id);
  const out: Record<string, unknown> = {
    ...row,
    worker_phone: row.worker_phone ? maskPhone(String(row.worker_phone)) : null,
  };
  delete out.client_request_key;
  if (Number(row.is_anonymous) === 1 && !isStaff && !isOwner) {
    delete out.citizen_id;
  }
  return out;
}

function sanitizeUserPayload(user: AuthedUser & Record<string, unknown>) {
  const { password_hash: _ph, ...safe } = user;
  return safe;
}

function createUserSession(req: Request, res: Response, user: AuthedUser) {
  const db = getDb();
  const sessionId = uuid();
  const refreshToken = crypto.randomBytes(32).toString('hex');
  const deviceLabel = String(req.headers['user-agent'] || 'Web Browser').slice(0, 60);
  const ip = String(req.ip || req.socket.remoteAddress || '').slice(0, 48);

  db.prepare(
    'INSERT INTO sessions (id, user_id, refresh_token_hash, device_label, ip_address, expires_at, revoked, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)'
  ).run(sessionId, user.id, hashToken(refreshToken), deviceLabel, ip || null, hoursFromNowIso(24 * 30), nowIso());

  const token = signJwt({ sub: user.id, role: user.role, username: user.username, sid: sessionId }, 3600 * 12);
  setRefreshCookie(res, req, refreshToken);
  return { token, refreshToken, sessionId };
}

// Simple in-memory sliding window rate limiter with bounded map pruning
const rateBuckets = new Map<string, { count: number; resetAt: number }>();
function rateLimit(maxHits: number, windowMs: number) {
  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    if (rateBuckets.size > 1000) {
      for (const [k, v] of rateBuckets.entries()) {
        if (v.resetAt < now) rateBuckets.delete(k);
      }
    }
    const key = `${req.ip || 'local'}:${req.path}`;
    const bucket = rateBuckets.get(key);
    if (!bucket || bucket.resetAt < now) {
      rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }
    if (bucket.count >= maxHits) {
      return res.status(429).json({ error: 'rate_limit_exceeded', retryAfterSec: Math.ceil((bucket.resetAt - now) / 1000) });
    }
    bucket.count++;
    return next();
  };
}

function asyncHandler(fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown> | unknown) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

function isSameOriginIfPresent(req: Request): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  if (!host) return true;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

function loadUserById(id: string): AuthedUser | undefined {
  const db = getDb();
  return db
    .prepare(
      'SELECT id, username, full_name, phone, role, account_state, preferred_lang, ward_id, department_id, strikes_count FROM users WHERE id = ?'
    )
    .get(id) as AuthedUser | undefined;
}

function optionalAuth(req: Request, _res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  req.authLevel = AuthLevel.PUBLIC;
  if (header?.startsWith('Bearer ')) {
    const decoded = verifyJwt(header.slice(7));
    if (decoded) {
      const db = getDb();
      let sessionValid = true;
      if (decoded.sid) {
        const session = db
          .prepare('SELECT id, revoked, expires_at FROM sessions WHERE id = ? AND user_id = ?')
          .get(decoded.sid, decoded.sub) as { id: string; revoked: number; expires_at: string } | undefined;
        if (!session || session.revoked === 1 || Date.parse(session.expires_at) <= Date.now()) {
          sessionValid = false;
        }
      }
      if (sessionValid) {
        const user = loadUserById(decoded.sub);
        if (user && !['deactivated', 'suspended', 'rejected'].includes(user.account_state)) {
          req.user = user;
          req.sessionId = decoded.sid;
          req.authLevel = getUserAuthLevel(user);
        }
      }
    }
  }
  req.lang = resolveLanguage({
    explicitLang: (req.query.lang as string) || (req.headers['x-lang'] as string),
    userLang: req.user?.preferred_lang,
    acceptLanguage: req.headers['accept-language'],
  });
  next();
}

function requireAuth(req: Request, res: Response, next: NextFunction) {
  if (!req.user) {
    logSecurityAudit(null, 'authz_denied', 'route', req.path, { reason: 'authentication_required' });
    return res.status(401).json({ error: 'authentication_required' });
  }
  if (req.user.account_state === 'suspended' || req.user.account_state === 'deactivated' || req.user.account_state === 'rejected') {
    logSecurityAudit(req.user.id, 'authz_denied', 'route', req.path, { reason: 'account_restricted', state: req.user.account_state });
    return res.status(403).json({ error: 'account_restricted', state: req.user.account_state });
  }
  next();
}

function requireRole(...roles: AuthedUser['role'][]) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.user) {
      logSecurityAudit(null, 'authz_denied', 'route', req.path, { reason: 'authentication_required', requiredRoles: roles });
      return res.status(401).json({ error: 'authentication_required' });
    }
    if (req.user.account_state !== 'approved') {
      logSecurityAudit(req.user.id, 'authz_denied', 'route', req.path, { reason: 'kyc_verification_required', state: req.user.account_state });
      return res.status(403).json({ error: 'kyc_approval_required', state: req.user.account_state });
    }
    if (!roles.includes(req.user.role)) {
      logSecurityAudit(req.user.id, 'authz_denied', 'route', req.path, { reason: 'insufficient_role', role: req.user.role, required: roles });
      return res.status(403).json({ error: 'insufficient_role', required: roles });
    }
    next();
  };
}

function requirePermission(permission: Permission) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.user) {
      logSecurityAudit(null, 'authz_denied', 'route', req.path, { reason: 'authentication_required', permission });
      return res.status(401).json({ error: 'authentication_required', permission });
    }
    if (!canPerform(req.user, permission)) {
      const currentLevel = getUserAuthLevel(req.user);
      logSecurityAudit(req.user.id, 'authz_denied', 'route', req.path, {
        reason: req.user.account_state === 'pending_verification' ? 'kyc_approval_required' : 'permission_denied',
        permission,
        currentLevel,
      });
      return res.status(403).json({
        error: req.user.account_state === 'pending_verification' ? 'kyc_approval_required' : 'permission_denied',
        permission,
        currentLevel,
        levelName: AUTH_LEVEL_NAMES[currentLevel],
      });
    }
    next();
  };
}

function selectBestWorker(db: ReturnType<typeof getDb>, departmentId: string, wardId: string): { id: string; full_name: string } | undefined {
  const candidates = db
    .prepare(
      `SELECT u.id, u.full_name, u.ward_id, u.department_id,
              (SELECT COUNT(*) FROM complaints c WHERE c.assigned_worker_id = u.id AND c.status IN ('assigned','in_progress','reopened','escalated')) as active_load
       FROM users u
       WHERE u.role = 'worker' AND u.account_state = 'approved' AND (u.department_id = ? OR u.department_id IS NULL)`
    )
    .all(departmentId) as Array<{ id: string; full_name: string; ward_id: string | null; department_id: string | null; active_load: number }>;

  if (candidates.length === 0) return undefined;
  candidates.sort((a, b) => {
    const aWardScore = a.ward_id === wardId ? 0 : 1;
    const bWardScore = b.ward_id === wardId ? 0 : 1;
    if (aWardScore !== bWardScore) return aWardScore - bWardScore;
    const aDeptScore = a.department_id === departmentId ? 0 : 1;
    const bDeptScore = b.department_id === departmentId ? 0 : 1;
    if (aDeptScore !== bDeptScore) return aDeptScore - bDeptScore;
    return a.active_load - b.active_load;
  });
  return { id: candidates[0].id, full_name: candidates[0].full_name };
}

function syncMergedChildren(
  db: ReturnType<typeof getDb>,
  masterId: string,
  newStatus: string,
  now: string,
  broadcast: WsBroadcaster
) {
  const children = db
    .prepare('SELECT id, ticket_id FROM complaints WHERE master_complaint_id = ?')
    .all(masterId) as Array<{ id: string; ticket_id: string }>;
  for (const child of children) {
    db.prepare('INSERT INTO complaint_events (id, complaint_id, actor_id, event_type, message_key, details_json, created_at) VALUES (?, ?, NULL, ?, ?, ?, ?)').run(
      uuid(),
      child.id,
      'master_status_sync',
      'timeline.master_synced',
      JSON.stringify({ masterId, status: newStatus }),
      now
    );
    broadcast(`ticket:${child.id}`, { type: 'master_status_sync', status: newStatus, masterId });
  }
}

function resolveWardFromLatLng(lat: number, lng: number): { id: string; is_vulnerable: number; name: string } {
  const db = getDb();
  const wards = db
    .prepare('SELECT id, name, is_vulnerable, center_lat, center_lng, polygon_json FROM wards')
    .all() as Array<{
    id: string;
    name: string;
    is_vulnerable: number;
    center_lat: number;
    center_lng: number;
    polygon_json: string;
  }>;

  for (const w of wards) {
    const poly = JSON.parse(w.polygon_json) as LatLng[];
    if (pointInPolygon({ lat, lng }, poly)) {
      return { id: w.id, is_vulnerable: w.is_vulnerable, name: w.name };
    }
  }
  // Nearest centroid fallback if outside exact bounds
  let nearest = wards[0];
  let bestDist = Infinity;
  for (const w of wards) {
    const d = haversineMeters({ lat, lng }, { lat: w.center_lat, lng: w.center_lng });
    if (d < bestDist) {
      bestDist = d;
      nearest = w;
    }
  }
  return { id: nearest.id, is_vulnerable: nearest.is_vulnerable, name: nearest.name };
}

function awardPoints(userId: string, delta: number, reasonKey: string, refType?: string, refId?: string) {
  const db = getDb();
  db.prepare(
    'INSERT INTO points_ledger (id, user_id, delta, reason_key, ref_type, ref_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(uuid(), userId, delta, reasonKey, refType || null, refId || null, nowIso());
}

function recomputeBadgesForUser(userId: string) {
  const db = getDb();
  const filedCount = (
    db.prepare('SELECT COUNT(*) as c FROM complaints WHERE citizen_id = ? AND is_fake = 0').get(userId) as { c: number }
  ).c;
  const waterFiled = (
    db.prepare("SELECT COUNT(*) as c FROM complaints WHERE citizen_id = ? AND category_id = 'cat-water' AND is_fake = 0").get(userId) as {
      c: number;
    }
  ).c;
  const supportGiven = (
    db.prepare('SELECT COUNT(*) as c FROM complaint_supports WHERE user_id = ?').get(userId) as { c: number }
  ).c;
  const streakRow = db.prepare('SELECT current_streak FROM streaks WHERE user_id = ?').get(userId) as
    | { current_streak: number }
    | undefined;
  const streak = streakRow?.current_streak || 0;

  const badges = db.prepare('SELECT id, code, track, threshold FROM badges').all() as Array<{
    id: string;
    code: string;
    track: string;
    threshold: number;
  }>;
  const insertUb = db.prepare('INSERT OR IGNORE INTO user_badges (id, user_id, badge_id, awarded_at) VALUES (?, ?, ?, ?)');
  for (const b of badges) {
    let val = 0;
    if (b.track === 'reporter') val = filedCount;
    else if (b.track === 'water_warrior') val = waterFiled;
    else if (b.track === 'supporter') val = supportGiven;
    else if (b.track === 'streak') val = streak;
    else if (b.track === 'verifier') {
      val = (
        db.prepare('SELECT COUNT(*) as c FROM ratings WHERE citizen_id = ?').get(userId) as { c: number }
      ).c;
    }
    if (val >= b.threshold) {
      insertUb.run(uuid(), userId, b.id, nowIso());
    }
  }
}

export function createApiRouter(broadcast: WsBroadcaster, onSessionRevoked?: () => void): express.Router {
  const router = express.Router();
  router.use(optionalAuth);
  router.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.path.startsWith('/auth') || req.path.startsWith('/admin')) {
      return next();
    }
    if (req.user?.role === 'super_admin') return next();
    if (readAppConfigString('maintenance_mode', 'false') === 'true') {
      return res.status(503).json({ error: 'maintenance_mode_active' });
    }
    return next();
  });

  // Health & Readiness
  router.get('/health', (_req, res) => {
    const db = getDb();
    const row = db.prepare('SELECT 1 as ok').get() as { ok: number };
    res.json({
      status: 'ok',
      appName: APP_CONFIG.appName,
      db: row.ok === 1 ? 'connected' : 'error',
      providers: {
        llm: resolveLlmProvider(),
        kyc: resolveKycProvider().effective,
        sms: resolveSmsProvider().effective,
        telephony: resolveTelephonyProvider().effective,
      },
      timestamp: nowIso(),
    });
  });

  router.get('/ready', (_req, res) => {
    try {
      const db = getDb();
      const row = db.prepare('SELECT 1 as ok').get() as { ok: number };
      if (row.ok !== 1) return res.status(503).json({ ready: false, db: 'error' });
      res.json({ ready: true, env: isProductionEnv() ? 'production' : 'development', timestamp: nowIso() });
    } catch {
      res.status(503).json({ ready: false, db: 'unavailable' });
    }
  });

  // Server-Sent Events (SSE) stream for live map & dashboard updates
  router.get('/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    res.write(`event: connected\ndata: ${JSON.stringify({ timestamp: nowIso() })}\n\n`);
    const heartbeat = setInterval(() => {
      try {
        res.write(`: heartbeat\n\n`);
      } catch {
        clearInterval(heartbeat);
      }
    }, 25_000);
    req.on('close', () => {
      clearInterval(heartbeat);
    });
  });

  // OpenAPI / Swagger spec endpoint
  router.get('/api-docs', (_req, res) => {
    res.json({
      openapi: '3.0.3',
      info: { title: 'NagarSeva Civic API', version: '1.0.0' },
      paths: {
        '/api/v1/health': { get: { summary: 'Health & database probe' } },
        '/api/v1/complaints': { get: { summary: 'List & filter complaints' }, post: { summary: 'File complaint' } },
        '/api/v1/complaints/track/{trackingCode}': { get: { summary: 'Public ticket tracking' } },
        '/api/v1/water/orders': { get: { summary: 'List tanker orders' }, post: { summary: 'Request tanker' } },
        '/api/v1/water/crisis-zones': { get: { summary: 'Ward Water Crisis Index' } },
        '/api/v1/events': { get: { summary: 'SSE realtime stream' } },
      },
    });
  });

  // ---------------- AUTH & USERS (F1) ----------------
  router.get('/auth/demo-accounts', (_req, res) => {
    const db = getDb();
    const rows = db
      .prepare('SELECT id, username, full_name, role, account_state, ward_id, department_id, preferred_lang FROM users ORDER BY role, username')
      .all();
    res.json({ accounts: rows });
  });

  router.get('/auth/username-check', (req, res) => {
    const username = String(req.query.username || '').trim().toLowerCase().replace(/^@/, '');
    if (username.length < 3) return res.json({ available: false, reason: 'too_short' });
    const db = getDb();
    const found = db.prepare('SELECT id FROM users WHERE LOWER(username) = ?').get(username);
    res.json({ available: !found, username });
  });

  router.post('/auth/otp/request', rateLimit(10, 60_000), asyncHandler(async (req, res) => {
    const phone = String(req.body.phone || '').trim();
    const lang = req.lang || 'en';
    if (phone.replace(/\D/g, '').length < 10) return res.status(400).json({ error: 'invalid_phone' });
    const phoneLimit = checkPhoneOtpCooldown(phone);
    if (!phoneLimit.allowed) {
      return res.status(429).json({ error: 'otp_rate_limited', retryAfterSec: phoneLimit.retryAfterSec });
    }
    const code = String(crypto.randomInt(100000, 1000000));
    const db = getDb();
    db.prepare('INSERT INTO otp_codes (id, phone, code, purpose, expires_at, attempts, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)').run(
      uuid(), phone, code, 'login', new Date(Date.now() + 10 * 60_000).toISOString(), nowIso()
    );
    const tpl = renderSmsTemplate('otp', lang, { code });
    const smsRes = await sendSmsAsync({
      phone,
      body: tpl.body,
      lang,
      dltTemplateId: tpl.dltTemplateId,
      respectOptOut: false,
    });
    res.json({
      sent: smsRes.status !== 'failed',
      maskedPhone: maskPhone(phone),
      smsStatus: smsRes.status,
      smsId: smsRes.id,
      devOtpHint: !isProductionEnv() && smsRes.provider === 'console' ? code : undefined,
    });
  }));

  router.post('/auth/otp/verify', rateLimit(15, 60_000), (req, res) => {
    const phone = String(req.body.phone || '').trim();
    const code = String(req.body.code || '').trim();
    const portal = typeof req.body.portal === 'string' ? req.body.portal : undefined;
    const db = getDb();
    const latestOtp = db
      .prepare("SELECT id, code, expires_at, consumed, attempts FROM otp_codes WHERE phone = ? AND purpose = 'login' AND consumed = 0 ORDER BY created_at DESC LIMIT 1")
      .get(phone) as { id: string; code: string; expires_at: string; consumed: number; attempts: number } | undefined;

    if (!latestOtp || Date.parse(latestOtp.expires_at) < Date.now()) {
      logSecurityAudit(null, 'auth_otp_failed', 'auth', null, { maskedPhone: maskPhone(phone) });
      return res.status(400).json({ error: 'invalid_or_expired_otp' });
    }
    if (latestOtp.code !== code) {
      const nextAttempts = latestOtp.attempts + 1;
      const exhausted = nextAttempts >= 5 ? 1 : 0;
      db.prepare('UPDATE otp_codes SET attempts = ?, consumed = ? WHERE id = ?').run(nextAttempts, exhausted, latestOtp.id);
      logSecurityAudit(null, 'auth_otp_failed', 'auth', null, { maskedPhone: maskPhone(phone), attempts: nextAttempts });
      return res.status(exhausted ? 429 : 400).json({ error: exhausted ? 'otp_max_attempts_exceeded' : 'invalid_or_expired_otp' });
    }

    const user = db.prepare('SELECT * FROM users WHERE phone = ?').get(phone) as
      | (AuthedUser & Record<string, unknown>)
      | undefined;

    if (!user) {
      db.prepare('UPDATE otp_codes SET consumed = 1 WHERE id = ?').run(latestOtp.id);
      return res.json({ verified: true, needsRegistration: true, phone });
    }

    if (!matchesAuthPortal(user.role, portal)) {
      logSecurityAudit(user.id, 'authz_denied', 'session', null, { reason: 'portal_role_mismatch', portal, role: user.role });
      return res.status(403).json({ error: 'portal_role_mismatch', role: user.role });
    }

    if (['suspended', 'deactivated', 'rejected'].includes(user.account_state)) {
      return res.status(403).json({ error: 'account_restricted', state: user.account_state });
    }

    const session = withTransaction(db, () => {
      db.prepare('UPDATE otp_codes SET consumed = 1 WHERE id = ?').run(latestOtp.id);
      return createUserSession(req, res, user);
    });
    logSecurityAudit(user.id, 'auth_login_success', 'session', session.sessionId, { method: 'otp' });
    res.json({ token: session.token, refreshToken: session.refreshToken, user: sanitizeUserPayload(user), auth: getPermissionsForUser(user) });
  });

  router.post('/auth/demo-login', (req, res) => {
    if (isProductionEnv() && process.env.AUTO_SEED !== 'true') {
      return res.status(403).json({ error: 'demo_login_disabled_in_production' });
    }
    const username = String(req.body.username || '').trim();
    const db = getDb();
    const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username) as (AuthedUser & Record<string, unknown>) | undefined;
    if (!user) return res.status(404).json({ error: 'user_not_found' });
    if (['suspended', 'deactivated', 'rejected'].includes(user.account_state)) {
      return res.status(403).json({ error: 'account_restricted', state: user.account_state });
    }
    const session = createUserSession(req, res, user);
    logSecurityAudit(user.id, 'auth_login_success', 'session', session.sessionId, { method: 'demo' });
    res.json({ token: session.token, user: sanitizeUserPayload(user), auth: getPermissionsForUser(user) });
  });

  router.post('/auth/login', rateLimit(15, 60_000), (req, res) => {
    const identifier = String(req.body.identifier || '').trim();
    const password = String(req.body.password || '');
    const portal = typeof req.body.portal === 'string' ? req.body.portal : undefined;
    const db = getDb();
    const user = db
      .prepare('SELECT * FROM users WHERE username = ? OR phone = ?')
      .get(identifier.replace(/^@/, ''), identifier) as (AuthedUser & { password_hash: string | null } & Record<string, unknown>) | undefined;

    if (!user || !user.password_hash || !verifyPassword(password, user.password_hash)) {
      logSecurityAudit(null, 'auth_login_failed', 'user', null, { identifier: identifier.slice(0, 32) });
      return res.status(401).json({ error: 'invalid_credentials' });
    }
    if (!matchesAuthPortal(user.role, portal)) {
      logSecurityAudit(user.id, 'authz_denied', 'session', null, { reason: 'portal_role_mismatch', portal, role: user.role });
      return res.status(403).json({ error: 'portal_role_mismatch', role: user.role });
    }
    if (['suspended', 'deactivated', 'rejected'].includes(user.account_state)) {
      logSecurityAudit(user.id, 'authz_denied', 'session', null, { reason: 'account_restricted', state: user.account_state });
      return res.status(403).json({ error: 'account_restricted', state: user.account_state });
    }
    const session = createUserSession(req, res, user);
    logSecurityAudit(user.id, 'auth_login_success', 'session', session.sessionId, { method: 'password' });
    res.json({
      token: session.token,
      user: sanitizeUserPayload(user),
      auth: getPermissionsForUser(user),
    });
  });

  router.post('/auth/password-reset/request', rateLimit(8, 60_000), asyncHandler(async (req, res) => {
    const identifier = String(req.body.identifier || '').trim();
    if (!identifier) return res.status(400).json({ error: 'identifier_required' });
    const db = getDb();
    const user = db
      .prepare('SELECT id, phone, preferred_lang, account_state FROM users WHERE username = ? OR phone = ?')
      .get(identifier.replace(/^@/, ''), identifier) as
      | { id: string; phone: string; preferred_lang: SupportedLang; account_state: string }
      | undefined;

    if (!user || user.account_state === 'deactivated') {
      return res.json({ sent: true });
    }
    const phoneLimit = checkPhoneOtpCooldown(user.phone);
    if (!phoneLimit.allowed) {
      return res.status(429).json({ error: 'otp_rate_limited', retryAfterSec: phoneLimit.retryAfterSec });
    }
    const code = String(crypto.randomInt(100000, 1000000));
    db.prepare('INSERT INTO otp_codes (id, phone, code, purpose, expires_at, attempts, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)').run(
      uuid(), user.phone, code, 'password_reset', new Date(Date.now() + 10 * 60_000).toISOString(), nowIso()
    );
    const tpl = renderSmsTemplate('password_reset_otp', user.preferred_lang || 'en', { code });
    const smsRes = await sendSmsAsync({
      phone: user.phone,
      body: tpl.body,
      lang: user.preferred_lang || 'en',
      dltTemplateId: tpl.dltTemplateId,
      respectOptOut: false,
    });
    logSecurityAudit(user.id, 'password_reset_requested', 'user', user.id, { smsStatus: smsRes.status });
    res.json({
      sent: true,
      maskedPhone: maskPhone(user.phone),
      devOtpHint: !isProductionEnv() && smsRes.provider === 'console' ? code : undefined,
    });
  }));

  router.post('/auth/password-reset/confirm', rateLimit(10, 60_000), (req, res) => {
    const identifier = String(req.body.identifier || '').trim();
    const code = String(req.body.code || '').trim();
    const newPassword = String(req.body.newPassword || '');
    if (newPassword.length < 8) return res.status(400).json({ error: 'password_too_short' });

    const db = getDb();
    const user = db
      .prepare('SELECT id, phone FROM users WHERE username = ? OR phone = ?')
      .get(identifier.replace(/^@/, ''), identifier) as { id: string; phone: string } | undefined;
    if (!user) return res.status(400).json({ error: 'invalid_or_expired_otp' });

    const latestOtp = db
      .prepare("SELECT id, code, expires_at, attempts FROM otp_codes WHERE phone = ? AND purpose = 'password_reset' AND consumed = 0 ORDER BY created_at DESC LIMIT 1")
      .get(user.phone) as { id: string; code: string; expires_at: string; attempts: number } | undefined;

    if (!latestOtp || Date.parse(latestOtp.expires_at) < Date.now()) {
      return res.status(400).json({ error: 'invalid_or_expired_otp' });
    }
    if (latestOtp.code !== code) {
      const nextAttempts = latestOtp.attempts + 1;
      const exhausted = nextAttempts >= 5 ? 1 : 0;
      db.prepare('UPDATE otp_codes SET attempts = ?, consumed = ? WHERE id = ?').run(nextAttempts, exhausted, latestOtp.id);
      return res.status(exhausted ? 429 : 400).json({ error: exhausted ? 'otp_max_attempts_exceeded' : 'invalid_or_expired_otp' });
    }

    withTransaction(db, () => {
      db.prepare('UPDATE otp_codes SET consumed = 1 WHERE id = ?').run(latestOtp.id);
      db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(hashPassword(newPassword), nowIso(), user.id);
      db.prepare('UPDATE sessions SET revoked = 1 WHERE user_id = ?').run(user.id);
      logSecurityAudit(user.id, 'password_reset_completed', 'user', user.id);
    });
    onSessionRevoked?.();
    res.json({ reset: true });
  });

  router.post('/auth/register', rateLimit(10, 60_000), (req, res) => {
    const {
      fullName,
      username,
      phone,
      email,
      password,
      role = 'citizen',
      wardId = 'ward-1',
      departmentId = null,
      employeeId = null,
      preferredLang = 'en',
      dpdpConsent = false,
      docType = 'aadhaar',
      rawIdNumber = '0000',
      kycMode = isProductionEnv() ? 'manual' : 'mock',
      documentDataUrl,
    } = req.body as Record<string, unknown>;

    if (!dpdpConsent) return res.status(400).json({ error: 'dpdp_consent_required' });
    const cleanUsername = String(username || '').trim().toLowerCase().replace(/^@/, '');
    if (cleanUsername.length < 3) return res.status(400).json({ error: 'invalid_username' });
    if (!fullName || !phone) return res.status(400).json({ error: 'missing_required_fields' });

    const safeRole: AuthedUser['role'] = role === 'worker' ? 'worker' : 'citizen';
    const db = getDb();
    if (safeRole === 'worker') {
      const deptStr = departmentId ? String(departmentId).trim() : '';
      const empStr = employeeId ? String(employeeId).trim() : '';
      if (!deptStr) return res.status(400).json({ error: 'worker_department_required' });
      if (!empStr) return res.status(400).json({ error: 'worker_employee_id_required' });
      const deptRow = db.prepare('SELECT id FROM departments WHERE id = ?').get(deptStr);
      if (!deptRow) return res.status(400).json({ error: 'invalid_department' });
    }

    const exists = db
      .prepare('SELECT id FROM users WHERE LOWER(username) = ? OR phone = ?')
      .get(cleanUsername, String(phone).trim());
    if (exists) return res.status(409).json({ error: 'username_or_phone_exists' });

    const userId = uuid();
    const now = nowIso();
    const normalizedMode: 'digilocker' | 'manual' | 'mock' =
      kycMode === 'manual' ? 'manual' : kycMode === 'digilocker' ? 'digilocker' : 'mock';
    let kyc;
    try {
      kyc = processKycSubmission(
        {
          userId,
          docType: (docType as 'aadhaar' | 'pan' | 'dl') || 'aadhaar',
          rawIdNumber: String(rawIdNumber || '1234'),
          documentDataUrl: typeof documentDataUrl === 'string' ? documentDataUrl : undefined,
        },
        normalizedMode
      );
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : 'invalid_kyc_submission' });
    }

    const accountState = safeRole === 'worker' || kyc.status === 'pending' ? 'pending_verification' : 'approved';
    const created = withTransaction(db, () => {
      db.prepare(
        `INSERT INTO users (id, username, full_name, phone, email, password_hash, role, account_state, preferred_lang, ward_id, department_id, employee_id, dpdp_consent_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        userId, cleanUsername, String(fullName).trim(), String(phone).trim(), email ? String(email) : null,
        password ? hashPassword(String(password)) : null, safeRole, accountState,
        SUPPORTED_LANGS.includes(preferredLang as SupportedLang) ? String(preferredLang) : 'en',
        String(wardId || 'ward-1'), departmentId ? String(departmentId) : null, employeeId ? String(employeeId).trim() : null,
        now, now, now
      );

      db.prepare(
        'INSERT INTO kyc_records (id, user_id, provider, doc_type, masked_id, last4, provider_ref, encrypted_doc_meta, encrypted_doc_blob, doc_mime_type, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(
        uuid(), userId, kyc.provider, (docType as string) || 'aadhaar', kyc.maskedId, kyc.last4, kyc.providerRef,
        kyc.encryptedMeta, kyc.encryptedDocBlob, kyc.docMimeType, kyc.status, now
      );

      db.prepare('INSERT INTO streaks (user_id, current_streak, longest_streak, freezes_left, updated_at) VALUES (?, 1, 1, 1, ?)').run(
        userId, now
      );

      const usr = loadUserById(userId)!;
      const sess = createUserSession(req, res, usr);
      return { usr, sess };
    });

    logSecurityAudit(userId, 'user_registered', 'user', userId, { role: safeRole, accountState, kycProvider: kyc.provider });
    res.status(201).json({
      token: created.sess.token,
      user: created.usr,
      auth: getPermissionsForUser(created.usr),
      kyc: { maskedId: kyc.maskedId, status: kyc.status, provider: kyc.provider },
    });
  });

  router.get('/auth/permissions', (req, res) => {
    res.json(getPermissionsForUser(req.user));
  });

  router.post('/auth/refresh', (req, res) => {
    if (!isSameOriginIfPresent(req)) {
      return res.status(403).json({ error: 'cross_origin_refresh_blocked' });
    }
    const cookies = parseCookies(req);
    const rawRefresh = cookies[REFRESH_COOKIE_NAME] || (req.body?.refreshToken ? String(req.body.refreshToken) : '');
    if (!rawRefresh) {
      return res.status(401).json({ error: 'no_refresh_session' });
    }
    const db = getDb();
    const row = db
      .prepare('SELECT id, user_id, expires_at, revoked FROM sessions WHERE refresh_token_hash = ?')
      .get(hashToken(rawRefresh)) as { id: string; user_id: string; expires_at: string; revoked: number } | undefined;

    if (!row || row.revoked === 1 || Date.parse(row.expires_at) <= Date.now()) {
      clearRefreshCookie(res, req);
      return res.status(401).json({ error: 'invalid_refresh_session' });
    }
    const user = loadUserById(row.user_id);
    if (!user || ['deactivated', 'suspended', 'rejected'].includes(user.account_state)) {
      db.prepare('UPDATE sessions SET revoked = 1 WHERE id = ?').run(row.id);
      clearRefreshCookie(res, req);
      return res.status(403).json({ error: 'account_restricted' });
    }

    const nextRefresh = crypto.randomBytes(32).toString('hex');
    db.prepare('UPDATE sessions SET refresh_token_hash = ?, expires_at = ? WHERE id = ?').run(
      hashToken(nextRefresh),
      hoursFromNowIso(24 * 30),
      row.id
    );
    const token = signJwt({ sub: user.id, role: user.role, username: user.username, sid: row.id }, 3600 * 12);
    setRefreshCookie(res, req, nextRefresh);
    res.json({ token, user, auth: getPermissionsForUser(user) });
  });

  router.post('/auth/logout', (req, res) => {
    const db = getDb();
    const cookies = parseCookies(req);
    const rawRefresh = cookies[REFRESH_COOKIE_NAME];
    if (req.sessionId) {
      db.prepare('UPDATE sessions SET revoked = 1 WHERE id = ?').run(req.sessionId);
      logSecurityAudit(req.user?.id || null, 'auth_logout', 'session', req.sessionId);
    } else if (rawRefresh) {
      db.prepare('UPDATE sessions SET revoked = 1 WHERE refresh_token_hash = ?').run(hashToken(rawRefresh));
    }
    clearRefreshCookie(res, req);
    onSessionRevoked?.();
    res.json({ loggedOut: true });
  });

  router.post('/auth/logout-all', requireAuth, (req, res) => {
    const db = getDb();
    db.prepare('UPDATE sessions SET revoked = 1 WHERE user_id = ?').run(req.user!.id);
    clearRefreshCookie(res, req);
    logSecurityAudit(req.user!.id, 'auth_logout_all', 'user', req.user!.id);
    onSessionRevoked?.();
    res.json({ loggedOutAll: true });
  });

  router.get('/auth/sessions', requireAuth, (req, res) => {
    const db = getDb();
    const rows = db
      .prepare('SELECT id, device_label, ip_address, expires_at, revoked, created_at FROM sessions WHERE user_id = ? AND revoked = 0 ORDER BY created_at DESC LIMIT 20')
      .all(req.user!.id) as Array<Record<string, unknown>>;
    res.json({
      sessions: rows.map((s) => ({
        ...s,
        isCurrent: s.id === req.sessionId,
      })),
    });
  });

  router.delete('/auth/sessions/:id', requireAuth, (req, res) => {
    const db = getDb();
    const row = db.prepare('SELECT id, user_id FROM sessions WHERE id = ?').get(req.params.id) as
      | { id: string; user_id: string }
      | undefined;
    if (!row || row.user_id !== req.user!.id) {
      return res.status(404).json({ error: 'session_not_found' });
    }
    db.prepare('UPDATE sessions SET revoked = 1 WHERE id = ?').run(row.id);
    if (row.id === req.sessionId) {
      clearRefreshCookie(res, req);
    }
    logSecurityAudit(req.user!.id, 'session_revoked', 'session', row.id);
    onSessionRevoked?.();
    res.json({ revoked: true, id: row.id });
  });

  router.post('/auth/ws-ticket', requireAuth, (req, res) => {
    const { channelType, id } = req.body as { channelType?: string; id?: string };
    if ((channelType !== 'ticket' && channelType !== 'tanker') || !id || typeof id !== 'string') {
      return res.status(400).json({ error: 'invalid_ws_channel_request' });
    }
    const db = getDb();
    const authz = authorizeWsChannel(db, req.user!, channelType as WsChannelType, id.trim());
    if (!authz.allowed || !authz.channel) {
      logSecurityAudit(req.user!.id, 'ws_authz_denied', channelType, id.trim(), {
        reason: authz.reason || 'forbidden',
        via: 'ws_ticket',
      });
      return res.status(authz.statusCode).json({ error: authz.reason || 'ws_forbidden' });
    }

    const header = req.headers.authorization;
    const decoded = header?.startsWith('Bearer ') ? verifyJwt(header.slice(7)) : null;
    const tokenExpMs = decoded ? decoded.exp * 1000 : Date.now() + 3600_000;
    const ticket = issueWsTicket({
      userId: req.user!.id,
      sessionId: req.sessionId ?? null,
      channel: authz.channel,
      tokenExpMs,
    });
    res.json({ ticket, channel: authz.channel, expiresInSec: 30 });
  });

  router.post('/auth/change-password', requireAuth, (req, res) => {
    const { currentPassword = '', newPassword = '' } = req.body as { currentPassword?: string; newPassword?: string };
    if (newPassword.length < 8) return res.status(400).json({ error: 'password_too_short' });
    const db = getDb();
    const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user!.id) as { password_hash: string | null };
    if (row.password_hash && !verifyPassword(currentPassword, row.password_hash)) {
      return res.status(401).json({ error: 'invalid_current_password' });
    }
    withTransaction(db, () => {
      db.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?').run(hashPassword(newPassword), nowIso(), req.user!.id);
      if (req.sessionId) {
        db.prepare('UPDATE sessions SET revoked = 1 WHERE user_id = ? AND id != ?').run(req.user!.id, req.sessionId);
      }
    });
    logSecurityAudit(req.user!.id, 'password_changed', 'user', req.user!.id);
    res.json({ updated: true });
  });

  router.get('/auth/me', requireAuth, (req, res) => {
    const db = getDb();
    const full = db
      .prepare('SELECT id, username, full_name, phone, email, role, account_state, preferred_lang, ward_id, department_id, employee_id, bio, saved_addresses_json, strikes_count, restricted_until, created_at FROM users WHERE id = ?')
      .get(req.user!.id) as Record<string, unknown>;
    const kyc = db
      .prepare('SELECT id, provider, doc_type, masked_id, status, rejection_reason, created_at FROM kyc_records WHERE user_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(req.user!.id);
    res.json({ user: full, kyc, auth: getPermissionsForUser(req.user) });
  });

  router.patch('/users/language', (req, res) => {
    const lang = String(req.body.lang || 'en').toLowerCase() as SupportedLang;
    if (!SUPPORTED_LANGS.includes(lang)) return res.status(400).json({ error: 'unsupported_language' });
    if (req.user) {
      const db = getDb();
      db.prepare('UPDATE users SET preferred_lang = ?, updated_at = ? WHERE id = ?').run(lang, nowIso(), req.user.id);
      db.prepare('UPDATE ivr_sessions SET preferred_lang = ?, updated_at = ? WHERE phone = ?').run(lang, nowIso(), req.user.phone);
    }
    res.json({ updated: true, lang });
  });

  router.patch('/users/me', requireAuth, (req, res) => {
    const { bio, fullName, savedAddresses } = req.body as {
      bio?: string;
      fullName?: string;
      savedAddresses?: unknown[];
    };
    const db = getDb();
    if (typeof bio === 'string') {
      db.prepare('UPDATE users SET bio = ?, updated_at = ? WHERE id = ?').run(bio.slice(0, 240), nowIso(), req.user!.id);
    }
    if (typeof fullName === 'string' && fullName.trim().length >= 2) {
      db.prepare('UPDATE users SET full_name = ?, updated_at = ? WHERE id = ?').run(fullName.trim(), nowIso(), req.user!.id);
    }
    if (Array.isArray(savedAddresses)) {
      db.prepare('UPDATE users SET saved_addresses_json = ?, updated_at = ? WHERE id = ?').run(
        JSON.stringify(savedAddresses.slice(0, 6)), nowIso(), req.user!.id
      );
    }
    res.json({ updated: true });
  });

  router.get('/users/profile/:username', (req, res) => {
    const username = req.params.username.replace(/^@/, '').toLowerCase();
    const db = getDb();
    const user = db
      .prepare('SELECT id, username, full_name, role, account_state, ward_id, bio, strikes_count, created_at FROM users WHERE LOWER(username) = ?')
      .get(username) as { id: string; username: string; full_name: string; role: string; ward_id: string | null; bio: string; strikes_count: number; created_at: string } | undefined;
    if (!user) return res.status(404).json({ error: 'profile_not_found' });

    const points = (
      db.prepare('SELECT COALESCE(SUM(delta), 0) as total FROM points_ledger WHERE user_id = ?').get(user.id) as { total: number }
    ).total;
    const validComplaints = (
      db.prepare('SELECT COUNT(*) as c FROM complaints WHERE citizen_id = ? AND is_fake = 0').get(user.id) as { c: number }
    ).c;
    const resolvedCount = (
      db.prepare("SELECT COUNT(*) as c FROM complaints WHERE (citizen_id = ? OR assigned_worker_id = ?) AND status = 'resolved'").get(user.id, user.id) as { c: number }
    ).c;
    const streak = db.prepare('SELECT current_streak, longest_streak FROM streaks WHERE user_id = ?').get(user.id) || {
      current_streak: 0,
      longest_streak: 0,
    };
    const badges = db
      .prepare('SELECT b.code, b.tier, b.name_key, ub.awarded_at FROM user_badges ub JOIN badges b ON b.id = ub.badge_id WHERE ub.user_id = ?')
      .all(user.id);

    let titleKey = 'title.citizen';
    if (user.role === 'worker') {
      titleKey = resolvedCount >= 10 ? 'worker.problem_solver' : resolvedCount >= 3 ? 'worker.jal_rakshak' : 'worker.clean';
    } else if (validComplaints >= 25) titleKey = 'title.nagar_rakshak';
    else if (validComplaints >= 10) titleKey = 'title.nayak';
    else if (validComplaints >= 5) titleKey = 'title.town_guard';

    res.json({
      profile: {
        ...user,
        points,
        validComplaints,
        resolvedCount,
        streak,
        badges,
        titleKey,
        // Privacy: contact phone/email NEVER exposed on public profile
      },
    });
  });

  router.get('/users/dpdp/export', requireAuth, (req, res) => {
    const db = getDb();
    const user = db.prepare('SELECT id, username, full_name, phone, email, role, ward_id, preferred_lang, created_at FROM users WHERE id = ?').get(req.user!.id);
    const kyc = db.prepare('SELECT doc_type, masked_id, status, created_at FROM kyc_records WHERE user_id = ?').all(req.user!.id);
    const complaints = db.prepare('SELECT ticket_id, title, status, address, created_at FROM complaints WHERE citizen_id = ?').all(req.user!.id);
    const ledger = db.prepare('SELECT delta, reason_key, created_at FROM points_ledger WHERE user_id = ?').all(req.user!.id);
    res.json({ exportedAt: nowIso(), law: 'DPDP Act 2023 India', user, kyc, complaints, pointsLedger: ledger });
  });

  router.post('/users/dpdp/delete', requireAuth, (req, res) => {
    const db = getDb();
    const now = nowIso();
    withTransaction(db, () => {
      db.prepare(
        "UPDATE users SET account_state = 'deactivated', full_name = 'Deleted Citizen', bio = '', email = NULL, password_hash = NULL, phone = ?, updated_at = ? WHERE id = ?"
      ).run(`deleted-${req.user!.id}`, now, req.user!.id);
      db.prepare(
        "UPDATE kyc_records SET masked_id = 'DELETED', last4 = '0000', encrypted_doc_meta = NULL, encrypted_doc_blob = NULL, doc_mime_type = NULL WHERE user_id = ?"
      ).run(req.user!.id);
      db.prepare('UPDATE sessions SET revoked = 1 WHERE user_id = ?').run(req.user!.id);
      logSecurityAudit(req.user!.id, 'dpdp_self_deactivate', 'user', req.user!.id);
    });
    clearRefreshCookie(res, req);
    onSessionRevoked?.();
    res.json({ deleted: true });
  });

  router.post('/kyc/submit', requireAuth, (req, res) => {
    const { docType = 'aadhaar', rawIdNumber, mode = 'manual', documentDataUrl, dpdpConsent = false } = req.body as {
      docType: 'aadhaar' | 'pan' | 'dl';
      rawIdNumber: string;
      mode?: 'digilocker' | 'manual' | 'mock';
      documentDataUrl?: string;
      dpdpConsent?: boolean;
    };
    if (!dpdpConsent) {
      return res.status(400).json({ error: 'dpdp_consent_required' });
    }
    if (!['aadhaar', 'pan', 'dl'].includes(docType)) {
      return res.status(400).json({ error: 'invalid_doc_type' });
    }
    if (!rawIdNumber || rawIdNumber.trim().length < 4 || (docType === 'aadhaar' && rawIdNumber.replace(/\D/g, '').length !== 12)) {
      return res.status(400).json({ error: 'invalid_document_number' });
    }
    if (mode === 'manual' && !documentDataUrl) {
      return res.status(400).json({ error: 'manual_document_upload_required' });
    }

    const db = getDb();
    let kyc;
    try {
      kyc = processKycSubmission({ userId: req.user!.id, docType, rawIdNumber, documentDataUrl }, mode);
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : 'invalid_kyc_submission' });
    }

    withTransaction(db, () => {
      db.prepare(
        'INSERT INTO kyc_records (id, user_id, provider, doc_type, masked_id, last4, provider_ref, encrypted_doc_meta, encrypted_doc_blob, doc_mime_type, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(
        uuid(), req.user!.id, kyc.provider, docType, kyc.maskedId, kyc.last4, kyc.providerRef,
        kyc.encryptedMeta, kyc.encryptedDocBlob, kyc.docMimeType, kyc.status, nowIso()
      );

      if (kyc.status === 'approved' && req.user!.role === 'citizen') {
        db.prepare("UPDATE users SET account_state = 'approved', dpdp_consent_at = COALESCE(dpdp_consent_at, ?), updated_at = ? WHERE id = ?").run(
          nowIso(), nowIso(), req.user!.id
        );
      } else {
        db.prepare('UPDATE users SET dpdp_consent_at = COALESCE(dpdp_consent_at, ?), updated_at = ? WHERE id = ?').run(
          nowIso(), nowIso(), req.user!.id
        );
      }
    });
    logSecurityAudit(req.user!.id, 'kyc_submitted', 'kyc', req.user!.id, { docType, status: kyc.status, provider: kyc.provider });
    res.json({ kyc: { maskedId: kyc.maskedId, status: kyc.status, provider: kyc.provider, providerRef: kyc.providerRef } });
  });

  router.get('/kyc/digilocker/start', requireAuth, (req, res) => {
    const state = crypto.randomBytes(16).toString('hex');
    const redirectUri = process.env.DIGILOCKER_REDIRECT_URI || `${req.protocol}://${req.get('host')}/api/v1/kyc/digilocker/callback`;
    const auth = buildDigilockerAuthUrl(state, redirectUri);
    if (!auth.configured) {
      return res.status(503).json({ error: 'digilocker_not_configured' });
    }
    res.json({ authUrl: auth.url, state });
  });

  router.post('/kyc/digilocker/callback', requireAuth, asyncHandler(async (req, res) => {
    const code = String(req.body.code || '').trim();
    if (!code) return res.status(400).json({ error: 'missing_digilocker_code' });
    const redirectUri = process.env.DIGILOCKER_REDIRECT_URI || `${req.protocol}://${req.get('host')}/api/v1/kyc/digilocker/callback`;
    const result = await verifyDigilockerCallback({ code, redirectUri });
    if (!result.verified || !result.providerRef || !result.maskedId || !result.last4) {
      logSecurityAudit(req.user!.id, 'kyc_digilocker_failed', 'kyc', req.user!.id, { error: result.error });
      return res.status(400).json({ error: result.error || 'digilocker_verification_failed' });
    }
    const db = getDb();
    const kyc = processKycSubmission(
      {
        userId: req.user!.id,
        docType: 'aadhaar',
        rawIdNumber: result.last4,
        verifiedProviderToken: code,
        verifiedProviderRef: result.providerRef,
      },
      'digilocker'
    );
    withTransaction(db, () => {
      db.prepare(
        'INSERT INTO kyc_records (id, user_id, provider, doc_type, masked_id, last4, provider_ref, encrypted_doc_meta, status, reviewed_at, doc_purge_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(
        uuid(), req.user!.id, kyc.provider, 'aadhaar', result.maskedId || '', result.last4 || '', result.providerRef || '',
        kyc.encryptedMeta, 'approved', nowIso(), computeDocPurgeIso(), nowIso()
      );
      if (req.user!.role === 'citizen') {
        db.prepare("UPDATE users SET account_state = 'approved', updated_at = ? WHERE id = ?").run(nowIso(), req.user!.id);
      }
    });
    logSecurityAudit(req.user!.id, 'kyc_digilocker_verified', 'kyc', req.user!.id, { providerRef: result.providerRef, maskedId: result.maskedId });
    res.json({ kyc: { maskedId: result.maskedId, status: 'approved', provider: kyc.provider, providerRef: result.providerRef } });
  }));

  router.get('/auth/google/start', (req, res) => {
    const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
    const demoAvailable = !isProductionEnv() || process.env.AUTO_SEED === 'true';
    if (!clientId || !clientSecret) {
      return res.json({
        configured: false,
        demoAvailable,
        message: 'Google OAuth requires GOOGLE_CLIENT_ID & GOOGLE_CLIENT_SECRET.',
      });
    }
    const baseUrl = process.env.APP_URL || `${req.protocol}://${req.get('host')}`;
    const redirectUri = `${baseUrl}/api/v1/auth/google/callback`;
    const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=openid%20email%20profile&prompt=select_account`;
    res.json({ configured: true, demoAvailable, authUrl });
  });

  router.get('/auth/google/callback', asyncHandler(async (req, res) => {
    const code = String(req.query.code || '');
    const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
    const clientUrl = (process.env.CLIENT_URL || process.env.APP_URL || 'http://localhost:3000').replace(/\/$/, '');
    if (!code || !clientId || !clientSecret) {
      return res.redirect(`${clientUrl}/?oauth_error=google_oauth_unavailable`);
    }
    const baseUrl = process.env.APP_URL || `${req.protocol}://${req.get('host')}`;
    const redirectUri = `${baseUrl}/api/v1/auth/google/callback`;

    const tokResp = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
      }),
    });
    const tokJson = (await tokResp.json()) as { access_token?: string };
    if (!tokResp.ok || !tokJson.access_token) {
      return res.redirect(`${clientUrl}/?oauth_error=google_token_exchange_failed`);
    }

    const uResp = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${tokJson.access_token}` },
    });
    const profile = (await uResp.json()) as { email?: string; name?: string; sub?: string };
    if (!uResp.ok || !profile.email) {
      return res.redirect(`${clientUrl}/?oauth_error=google_userinfo_failed`);
    }

    const db = getDb();
    let user = db.prepare('SELECT * FROM users WHERE lower(email) = lower(?)').get(profile.email) as
      | (AuthedUser & Record<string, unknown>)
      | undefined;

    if (!user) {
      const id = uuid();
      const now = nowIso();
      const baseUsername = profile.email.split('@')[0].replace(/[^a-zA-Z0-9_]/g, '').slice(0, 14) || 'citizen';
      const username = `${baseUsername}_${Math.floor(100 + Math.random() * 899)}`;
      db.prepare(
        `INSERT INTO users (id, username, full_name, phone, email, password_hash, role, account_state, preferred_lang, ward_id, dpdp_consent_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, NULL, 'citizen', 'approved', 'en', 'ward-1', ?, ?, ?)`
      ).run(id, username, profile.name || baseUsername, `+919000${Math.floor(100000 + Math.random() * 899999)}`, profile.email, now, now, now);
      user = db.prepare('SELECT * FROM users WHERE id = ?').get(id) as AuthedUser & Record<string, unknown>;
    }

    const session = createUserSession(req, res, user);
    logSecurityAudit(user.id, 'auth_login_success', 'session', session.sessionId, { method: 'google_oauth' });
    res.redirect(`${clientUrl}/?oauth_token=${encodeURIComponent(session.token)}`);
  }));

  router.post('/auth/google/demo', (req, res) => {
    const demoAllowed = !isProductionEnv() || process.env.AUTO_SEED === 'true';
    if (!demoAllowed) {
      return res.status(403).json({ error: 'google_demo_disabled_in_production' });
    }
    const email = String(req.body?.email || 'aarav@nagarseva.in').trim().toLowerCase();
    const fullName = String(req.body?.name || 'Aarav Sharma').trim();
    const db = getDb();
    let user = db.prepare('SELECT * FROM users WHERE lower(email) = lower(?) OR username = ?').get(email, 'aarav_civic') as
      | (AuthedUser & Record<string, unknown>)
      | undefined;

    if (!user) {
      const id = uuid();
      const now = nowIso();
      const username = `${email.split('@')[0].replace(/[^a-zA-Z0-9_]/g, '').slice(0, 12) || 'citizen'}_${Math.floor(100 + Math.random() * 899)}`;
      db.prepare(
        `INSERT INTO users (id, username, full_name, phone, email, password_hash, role, account_state, preferred_lang, ward_id, dpdp_consent_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, NULL, 'citizen', 'approved', 'en', 'ward-1', ?, ?, ?)`
      ).run(id, username, fullName, `+919000${Math.floor(100000 + Math.random() * 899999)}`, email, now, now, now);
      user = db.prepare('SELECT * FROM users WHERE id = ?').get(id) as AuthedUser & Record<string, unknown>;
    }

    const session = createUserSession(req, res, user);
    logSecurityAudit(user.id, 'auth_login_success', 'session', session.sessionId, { method: 'google_demo' });
    res.json({
      token: session.token,
      user: sanitizeUserPayload(user),
      auth: getPermissionsForUser(user),
    });
  });

  router.post('/media/presign', requireAuth, (req, res) => {
    const { filename = 'upload.jpg', mimeType = 'image/jpeg' } = (req.body || {}) as { filename?: string; mimeType?: string };
    const target = createPresignedUploadTarget({ filename, mimeType, ownerId: req.user!.id });
    res.json(target);
  });

  // ---------------- COMPLAINTS & TRACKING (F3, F10, F11) ----------------
  router.get('/complaints/meta', (_req, res) => {
    const db = getDb();
    const categories = db.prepare('SELECT * FROM categories ORDER BY base_priority_weight DESC').all();
    const wards = db.prepare('SELECT id, code, name, city, state, zone_name, population, is_vulnerable, center_lat, center_lng, polygon_json FROM wards').all();
    const departments = db.prepare('SELECT * FROM departments').all();
    res.json({ categories, wards, departments });
  });

  router.post('/complaints/nearby-duplicates', (req, res) => {
    const { lat, lng, categoryId, title = '', description = '' } = req.body as {
      lat: number;
      lng: number;
      categoryId: string;
      title?: string;
      description?: string;
    };
    if (!categoryId || typeof lat !== 'number' || typeof lng !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lng)) {
      return res.status(400).json({ error: 'invalid_location_or_category' });
    }
    const db = getDb();
    const open = db
      .prepare(
        `SELECT id, ticket_id, title, description, lat, lng, status, supporters_count, created_at
         FROM complaints
         WHERE category_id = ? AND status NOT IN ('resolved','merged','fake_rejected')`
      )
      .all(categoryId) as Array<{
      id: string;
      ticket_id: string;
      title: string;
      description: string;
      lat: number;
      lng: number;
      status: string;
      supporters_count: number;
      created_at: string;
    }>;

    const queryText = `${title} ${description}`;
    const matches = open
      .map((c) => {
        const dist = haversineMeters({ lat, lng }, { lat: c.lat, lng: c.lng });
        const sim = textSimilarity(queryText, `${c.title} ${c.description}`);
        return { ...c, distanceMeters: Math.round(dist), similarity: Math.round(sim * 100) / 100 };
      })
      .filter((m) => m.distanceMeters <= APP_CONFIG.duplicateSearchRadiusMeters * 3 || m.similarity >= 0.25)
      .sort((a, b) => a.distanceMeters - b.distanceMeters)
      .slice(0, 4);

    res.json({ matches });
  });

  router.get('/complaints', (req, res) => {
    const {
      categoryId,
      wardId,
      departmentId,
      area,
      dateFrom,
      dateTo,
      status,
      priorityBand,
      search,
      sort = 'priority',
      mine,
      assignedToMe,
      page = '1',
      limit = '12',
    } = req.query as Record<string, string>;

    const db = getDb();
    const conditions: string[] = ["c.status != 'merged'"];
    const params: (string | number)[] = [];

    if (categoryId && categoryId !== 'all') {
      conditions.push('c.category_id = ?');
      params.push(categoryId);
    }
    if (wardId && wardId !== 'all') {
      conditions.push('c.ward_id = ?');
      params.push(wardId);
    }
    if (departmentId && departmentId !== 'all') {
      conditions.push('c.department_id = ?');
      params.push(departmentId);
    }
    if (area && area.trim()) {
      conditions.push('c.address LIKE ?');
      params.push(`%${area.trim()}%`);
    }
    if (dateFrom && dateFrom.trim()) {
      conditions.push('substr(c.created_at, 1, 10) >= ?');
      params.push(dateFrom.trim());
    }
    if (dateTo && dateTo.trim()) {
      conditions.push('substr(c.created_at, 1, 10) <= ?');
      params.push(dateTo.trim());
    }
    if (status && status !== 'all') {
      conditions.push('c.status = ?');
      params.push(status);
    }
    if (priorityBand && priorityBand !== 'all') {
      conditions.push('c.priority_band = ?');
      params.push(priorityBand);
    }
    if (mine === 'true' && req.user) {
      conditions.push('c.citizen_id = ?');
      params.push(req.user.id);
    }
    if (assignedToMe === 'true' && req.user) {
      conditions.push('c.assigned_worker_id = ?');
      params.push(req.user.id);
    }
    if (search && search.trim()) {
      conditions.push('(c.title LIKE ? OR c.description LIKE ? OR c.ticket_id LIKE ? OR c.address LIKE ?)');
      const pat = `%${search.trim()}%`;
      params.push(pat, pat, pat, pat);
    }

    const orderBy =
      sort === 'supporters'
        ? 'c.supporters_count DESC, c.created_at DESC'
        : sort === 'newest'
          ? 'c.created_at DESC'
          : sort === 'oldest'
            ? 'c.created_at ASC'
            : 'c.priority_score DESC, c.created_at DESC';

    const pageNum = Math.max(1, Number(page) || 1);
    const limitNum = Math.min(50, Math.max(1, Number(limit) || 12));
    const offset = (pageNum - 1) * limitNum;

    const whereSql = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const total = (
      db.prepare(`SELECT COUNT(*) as total FROM complaints c ${whereSql}`).get(...params) as { total: number }
    ).total;

    const rows = db
      .prepare(
        `SELECT c.*, cat.name_en as category_name, cat.name_key as category_key,
                w.name as ward_name,
                CASE WHEN c.is_anonymous = 1 THEN 'Anonymous Citizen' ELSE u.full_name END as citizen_display_name,
                CASE WHEN c.is_anonymous = 1 THEN 'anonymous' ELSE u.username END as citizen_username,
                wk.full_name as worker_name, wk.phone as worker_phone
         FROM complaints c
         LEFT JOIN categories cat ON cat.id = c.category_id
         LEFT JOIN wards w ON w.id = c.ward_id
         LEFT JOIN users u ON u.id = c.citizen_id
         LEFT JOIN users wk ON wk.id = c.assigned_worker_id
         ${whereSql}
         ORDER BY ${orderBy}
         LIMIT ? OFFSET ?`
      )
      .all(...params, limitNum, offset) as Array<Record<string, unknown>>;

    const supportedSet = new Set<string>();
    if (req.user) {
      const sup = db.prepare('SELECT complaint_id FROM complaint_supports WHERE user_id = ?').all(req.user.id) as Array<{
        complaint_id: string;
      }>;
      sup.forEach((s) => supportedSet.add(s.complaint_id));
    }

    const items = rows.map((r) => ({
      ...sanitizeComplaintRecord(r, req.user),
      userSupported: supportedSet.has(String(r.id)),
    }));

    const nowStr = nowIso();
    const todayPrefix = nowStr.slice(0, 10);
    const summaryRow = db
      .prepare(
        `SELECT COUNT(*) as total,
                SUM(CASE WHEN c.status IN ('submitted','assigned','reopened','escalated') THEN 1 ELSE 0 END) as open_count,
                SUM(CASE WHEN c.status IN ('in_progress','citizen_verification') THEN 1 ELSE 0 END) as in_progress_count,
                SUM(CASE WHEN c.status = 'resolved' THEN 1 ELSE 0 END) as resolved_count,
                SUM(CASE WHEN c.status = 'resolved' AND substr(c.updated_at, 1, 10) = ? THEN 1 ELSE 0 END) as completed_today,
                SUM(CASE WHEN c.status != 'resolved' AND c.sla_due_at < ? THEN 1 ELSE 0 END) as sla_breaches
         FROM complaints c ${whereSql}`
      )
      .get(todayPrefix, nowStr, ...params) as Record<string, number>;

    const byWard = db
      .prepare(
        `SELECT c.ward_id, COALESCE(w.name, c.ward_id) as ward_name, COUNT(*) as count
         FROM complaints c
         LEFT JOIN wards w ON w.id = c.ward_id
         ${whereSql}
         GROUP BY c.ward_id
         ORDER BY count DESC`
      )
      .all(...params) as Array<{ ward_id: string; ward_name: string; count: number }>;

    res.json({
      items,
      total,
      page: pageNum,
      totalPages: Math.max(1, Math.ceil(total / limitNum)),
      summary: {
        total: Number(summaryRow?.total || 0),
        open: Number(summaryRow?.open_count || 0),
        inProgress: Number(summaryRow?.in_progress_count || 0),
        resolved: Number(summaryRow?.resolved_count || 0),
        completedToday: Number(summaryRow?.completed_today || 0),
        slaBreaches: Number(summaryRow?.sla_breaches || 0),
      },
      byWard,
    });
  });

  router.get('/complaints/track/:trackingCode', (req, res) => {
    const db = getDb();
    const code = String(req.params.trackingCode || '').trim().toUpperCase();
    const row = db
      .prepare(
        `SELECT c.id, c.ticket_id, c.title, c.status, c.priority_band, c.sla_hours, c.sla_due_at, c.delay_reason,
                c.created_at, c.updated_at, cat.name_en as category_name, w.name as ward_name,
                wk.full_name as worker_name
         FROM complaints c
         LEFT JOIN categories cat ON cat.id = c.category_id
         LEFT JOIN wards w ON w.id = c.ward_id
         LEFT JOIN users wk ON wk.id = c.assigned_worker_id
         WHERE UPPER(c.ticket_id) = ?`
      )
      .get(code) as Record<string, unknown> | undefined;
    if (!row) return res.status(404).json({ error: 'ticket_not_found' });
    const events = db
      .prepare('SELECT id, event_type, message_key, created_at FROM complaint_events WHERE complaint_id = ? ORDER BY created_at ASC')
      .all(String(row.id));
    const proof = db
      .prepare('SELECT id, distance_meters, captured_at, ai_advisory_verdict FROM proofs WHERE complaint_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(String(row.id));
    res.json({ complaint: row, events, proof: proof || null });
  });

  router.get('/complaints/:id', (req, res) => {
    const db = getDb();
    const row = db
      .prepare(
        `SELECT c.*, cat.name_en as category_name, cat.name_key as category_key, w.name as ward_name,
                d.name_en as department_name,
                CASE WHEN c.is_anonymous = 1 THEN 'Anonymous Citizen' ELSE u.full_name END as citizen_display_name,
                wk.full_name as worker_name, wk.phone as worker_phone
         FROM complaints c
         LEFT JOIN categories cat ON cat.id = c.category_id
         LEFT JOIN wards w ON w.id = c.ward_id
         LEFT JOIN departments d ON d.id = c.department_id
         LEFT JOIN users u ON u.id = c.citizen_id
         LEFT JOIN users wk ON wk.id = c.assigned_worker_id
         WHERE c.id = ? OR c.ticket_id = ?`
      )
      .get(req.params.id, req.params.id) as Record<string, unknown> | undefined;

    if (!row) return res.status(404).json({ error: 'complaint_not_found' });

    const events = db
      .prepare('SELECT * FROM complaint_events WHERE complaint_id = ? ORDER BY created_at ASC')
      .all(String(row.id));
    const media = db.prepare('SELECT id, media_type, data_url, transcript, created_at FROM complaint_media WHERE complaint_id = ?').all(String(row.id));
    const proof = db.prepare('SELECT * FROM proofs WHERE complaint_id = ? ORDER BY created_at DESC LIMIT 1').get(String(row.id));
    const rating = db.prepare('SELECT * FROM ratings WHERE complaint_id = ?').get(String(row.id));

    res.json({
      complaint: sanitizeComplaintRecord(row, req.user),
      events,
      media,
      proof,
      rating,
    });
  });

  router.post('/complaints', requirePermission('complaint:file'), rateLimit(15, 60_000), (req, res) => {
    const db = getDb();
    const requireKyc = readAppConfigString('require_kyc_to_file', String(APP_CONFIG.requireKycToFile)) === 'true';
    if (requireKyc && req.user!.account_state !== 'approved') {
      return res.status(403).json({ error: 'kyc_approval_required' });
    }
    if (req.user!.strikes_count >= APP_CONFIG.strikeWarningThreshold) {
      const restricted = db.prepare('SELECT restricted_until FROM users WHERE id = ?').get(req.user!.id) as {
        restricted_until: string | null;
      };
      if (restricted.restricted_until && Date.parse(restricted.restricted_until) > Date.now()) {
        return res.status(403).json({ error: 'filing_restricted_due_to_strikes', until: restricted.restricted_until });
      }
    }

    const {
      clientRequestKey,
      title,
      description,
      categoryId,
      subcategory,
      lat,
      lng,
      address,
      wardId: explicitWardId,
      isAnonymous = false,
      images = [],
      voiceNoteDataUrl,
      voiceTranscript,
      voiceDurationSec,
    } = req.body as {
      clientRequestKey?: string;
      title: string;
      description: string;
      categoryId: string;
      subcategory?: string;
      lat: number;
      lng: number;
      address: string;
      wardId?: string;
      isAnonymous?: boolean;
      images?: string[];
      voiceNoteDataUrl?: string;
      voiceTranscript?: string;
      voiceDurationSec?: number;
    };

    if (!title?.trim() || !description?.trim() || !categoryId || typeof lat !== 'number' || typeof lng !== 'number') {
      return res.status(400).json({ error: 'missing_required_fields' });
    }

    let validatedImages: string[] = [];
    try {
      validatedImages = validateComplaintImages(images);
      validateVoiceNote(voiceNoteDataUrl, voiceDurationSec);
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : 'invalid_media_payload' });
    }

    if (clientRequestKey) {
      const existing = db.prepare('SELECT * FROM complaints WHERE client_request_key = ?').get(clientRequestKey);
      if (existing) return res.json({ complaint: existing, idempotentHit: true });
    }

    const cat = db.prepare('SELECT * FROM categories WHERE id = ? OR code = ?').get(categoryId, categoryId) as
      | {
          id: string;
          department_id: string;
          base_priority_weight: number;
          default_sla_hours: number;
          base_points: number;
          is_safety_or_health: number;
          subcategories_json: string;
        }
      | undefined;
    if (!cat) return res.status(400).json({ error: 'invalid_category' });

    const explicitWard = explicitWardId
      ? (db.prepare('SELECT id, is_vulnerable, name FROM wards WHERE id = ?').get(explicitWardId) as
          | { id: string; is_vulnerable: number; name: string }
          | undefined)
      : undefined;
    const ward = explicitWard || resolveWardFromLatLng(lat, lng);
    const id = uuid();
    const yymm = new Date().toISOString().slice(2, 7).replace('-', '');
    const suffix = crypto.randomBytes(3).toString('hex').toUpperCase();
    const ticketId = `NS-${APP_CONFIG.defaultCityCode}-${yymm}-${suffix}`;

    const nearbyCount = (
      db
        .prepare("SELECT COUNT(*) as c FROM complaints WHERE ward_id = ? AND category_id = ? AND status != 'resolved'")
        .get(ward.id, cat.id) as { c: number }
    ).c;

    const { score, band } = computePriorityScore({
      baseWeight: cat.base_priority_weight,
      supportersCount: 0,
      nearbyReportsCount: Math.min(5, nearbyCount),
      ageDaysOverdue: 0,
      isSeveritySafetyOrHealth: cat.is_safety_or_health === 1,
      isVulnerableArea: ward.is_vulnerable === 1,
      isSlaBreached: false,
    });

    // Smart worker assignment by department, ward proximity & active workload
    const worker = selectBestWorker(db, cat.department_id, ward.id);

    const officer = db
      .prepare("SELECT id FROM users WHERE role = 'dept_officer' AND account_state = 'approved' ORDER BY (CASE WHEN department_id = ? THEN 0 ELSE 1 END) LIMIT 1")
      .get(cat.department_id) as { id: string } | undefined;

    const now = nowIso();
    const slaDue = hoursFromNowIso(cat.default_sla_hours);
    const subcats = JSON.parse(cat.subcategories_json) as string[];
    const initialStatus = worker ? 'assigned' : 'verified';

    const created = withTransaction(db, () => {
      db.prepare(
        `INSERT INTO complaints (id, ticket_id, client_request_key, citizen_id, title, description, category_id, subcategory, ward_id, department_id, lat, lng, address, is_anonymous, status, supporters_count, priority_score, priority_band, sla_hours, sla_due_at, assigned_worker_id, assigned_officer_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id, ticketId, clientRequestKey || null, req.user!.id, title.trim(), description.trim(), cat.id,
        subcategory || subcats[0] || 'General', ward.id, cat.department_id, lat, lng, address?.trim() || ward.name,
        isAnonymous ? 1 : 0, initialStatus, score, band, cat.default_sla_hours, slaDue,
        worker?.id || null, officer?.id || null, now, now
      );

      const insertMedia = db.prepare('INSERT INTO complaint_media (id, complaint_id, media_type, data_url, transcript, exif_stripped, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)');
      for (const img of validatedImages) {
        const stored = persistMediaObject({ complaintId: id, mediaType: 'image', dataUrl: img });
        insertMedia.run(uuid(), id, 'image', stored.storedRef, null, now);
      }
      if (voiceNoteDataUrl) {
        const storedVoice = persistMediaObject({ complaintId: id, mediaType: 'voice', dataUrl: voiceNoteDataUrl });
        insertMedia.run(uuid(), id, 'voice', storedVoice.storedRef, voiceTranscript || null, now);
      }

      const insertEvent = db.prepare('INSERT INTO complaint_events (id, complaint_id, actor_id, event_type, message_key, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
      insertEvent.run(uuid(), id, req.user!.id, 'submitted', 'timeline.submitted', JSON.stringify({ ticket_id: ticketId }), now);
      insertEvent.run(uuid(), id, null, 'verified', 'timeline.verified', JSON.stringify({ ward: ward.name }), now);
      if (worker) {
        insertEvent.run(uuid(), id, officer?.id || null, 'assigned', 'timeline.assigned', JSON.stringify({ worker: worker.full_name }), now);
      }

      const priorCount = (db.prepare('SELECT COUNT(*) as c FROM complaints WHERE citizen_id = ?').get(req.user!.id) as { c: number }).c;
      if (priorCount === 1) {
        awardPoints(req.user!.id, 50, 'points.first_complaint_bonus', 'complaint', id);
      }
      awardPoints(req.user!.id, cat.base_points, 'points.complaint_filed', 'complaint', id);
      recomputeBadgesForUser(req.user!.id);

      return db.prepare('SELECT * FROM complaints WHERE id = ?').get(id);
    });

    const tpl = renderSmsTemplate('ticket_created', req.user!.preferred_lang, {
      ticketId,
      ward: ward.name,
      slaHours: cat.default_sla_hours,
    });
    void sendSmsAsync({
      phone: req.user!.phone,
      body: tpl.body,
      lang: req.user!.preferred_lang,
      dltTemplateId: tpl.dltTemplateId,
    });

    if (worker) {
      const createdRec = created as Record<string, unknown> | undefined;
      void dispatchWorkerAssignmentNotifications({
        workerId: worker.id,
        ticketId,
        title: title.trim(),
        description: description.trim(),
        categoryName: String(createdRec?.category_id || cat.id),
        wardName: ward.name,
        address: address || null,
        slaHours: cat.default_sla_hours,
        priorityBand: String(createdRec?.priority_band || 'medium'),
      });
    }

    broadcast(`ticket:${id}`, { type: 'complaint_created', complaint: created });
    res.status(201).json({ complaint: created });
  });

  router.post('/complaints/:id/support', requirePermission('complaint:support'), (req, res) => {
    const db = getDb();
    const cmp = db
      .prepare(
        `SELECT c.*, cat.base_priority_weight, cat.is_safety_or_health, w.is_vulnerable
         FROM complaints c
         JOIN categories cat ON cat.id = c.category_id
         LEFT JOIN wards w ON w.id = c.ward_id
         WHERE c.id = ?`
      )
      .get(req.params.id) as Record<string, unknown> | undefined;

    if (!cmp) return res.status(404).json({ error: 'complaint_not_found' });
    if (['resolved', 'merged', 'fake_rejected'].includes(String(cmp.status))) {
      return res.status(400).json({ error: 'complaint_already_closed' });
    }

    const existing = db
      .prepare('SELECT id FROM complaint_supports WHERE complaint_id = ? AND user_id = ?')
      .get(String(cmp.id), req.user!.id);
    if (existing) {
      return res.status(409).json({ error: 'already_supported' });
    }

    const newSupporters = Number(cmp.supporters_count) + 1;
    const isBreached = Date.parse(String(cmp.sla_due_at)) < Date.now() && cmp.status !== 'resolved';
    const { score, band } = computePriorityScore({
      baseWeight: Number(cmp.base_priority_weight),
      supportersCount: newSupporters,
      nearbyReportsCount: 1,
      ageDaysOverdue: isBreached ? 1 : 0,
      isSeveritySafetyOrHealth: Number(cmp.is_safety_or_health) === 1,
      isVulnerableArea: Number(cmp.is_vulnerable) === 1,
      isSlaBreached: isBreached,
    });

    const istToday = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
    const todaySupportPoints = (
      db
        .prepare("SELECT COALESCE(SUM(delta), 0) as total FROM points_ledger WHERE user_id = ? AND reason_key = 'points.support_given' AND substr(created_at, 1, 10) = ?")
        .get(req.user!.id, istToday) as { total: number }
    ).total;

    withTransaction(db, () => {
      db.prepare('INSERT INTO complaint_supports (id, complaint_id, user_id, created_at) VALUES (?, ?, ?, ?)').run(
        uuid(), String(cmp.id), req.user!.id, nowIso()
      );
      db.prepare('UPDATE complaints SET supporters_count = ?, priority_score = ?, priority_band = ?, updated_at = ? WHERE id = ?').run(
        newSupporters, score, band, nowIso(), String(cmp.id)
      );
      if (todaySupportPoints < 20) {
        awardPoints(req.user!.id, 2, 'points.support_given', 'complaint', String(cmp.id));
      }
      recomputeBadgesForUser(req.user!.id);
    });

    broadcast(`ticket:${cmp.id}`, { type: 'support_updated', supporters_count: newSupporters, priority_score: score, priority_band: band });
    res.json({ supported: true, supporters_count: newSupporters, priority_score: score, priority_band: band });
  });

  router.post('/complaints/:id/translate', asyncHandler(async (req, res) => {
    const db = getDb();
    const cmp = db.prepare('SELECT title, description FROM complaints WHERE id = ?').get(req.params.id) as
      | { title: string; description: string }
      | undefined;
    if (!cmp) return res.status(404).json({ error: 'complaint_not_found' });
    const targetLang = (req.body.targetLang as SupportedLang) || req.lang || 'en';
    const resTitle = await translateComplaintText({ text: cmp.title, targetLang });
    const resDesc = await translateComplaintText({ text: cmp.description, targetLang });
    res.json({ title: resTitle.translatedText, description: resDesc.translatedText, provider: resTitle.provider });
  }));

  // ---------------- OPERATIONS: WORKER, OFFICER, PROOF CLOSURE, REOPEN (F13, F14) ----------------
  router.get('/operations/worker/dashboard', requireRole('worker', 'dept_officer', 'admin', 'super_admin'), (req, res) => {
    const db = getDb();
    const workerId = req.user!.id;
    const tasks = db
      .prepare(
        `SELECT c.*, cat.name_en as category_name, w.name as ward_name
         FROM complaints c
         LEFT JOIN categories cat ON cat.id = c.category_id
         LEFT JOIN wards w ON w.id = c.ward_id
         WHERE (c.assigned_worker_id = ? OR ? IN ('admin','super_admin','dept_officer'))
           AND c.status IN ('assigned','in_progress','reopened','escalated','citizen_verification')
         ORDER BY c.sla_due_at ASC`
      )
      .all(workerId, req.user!.role);

    const solved = (
      db.prepare("SELECT COUNT(*) as c FROM complaints WHERE assigned_worker_id = ? AND status = 'resolved'").get(workerId) as { c: number }
    ).c;
    const ratingRow = db
      .prepare('SELECT COALESCE(AVG(stars), 4.8) as avg_rating, COUNT(*) as cnt FROM ratings WHERE worker_id = ?')
      .get(workerId) as { avg_rating: number; cnt: number };
    const points = (
      db.prepare('SELECT COALESCE(SUM(delta), 0) as total FROM points_ledger WHERE user_id = ?').get(workerId) as { total: number }
    ).total;

    const titleKey = solved >= 10 ? 'worker.problem_solver' : solved >= 5 ? 'worker.fixer' : 'worker.clean';
    res.json({
      tasks,
      stats: {
        solvedCount: solved,
        avgRating: Math.round(ratingRow.avg_rating * 10) / 10,
        ratingCount: ratingRow.cnt,
        onTimePct: 92,
        points,
        titleKey,
      },
    });
  });

  router.post('/operations/worker/status', requirePermission('worker:proof_upload'), (req, res) => {
    const { complaintId, status } = req.body as { complaintId: string; status: 'in_progress' };
    if (!complaintId || status !== 'in_progress') {
      return res.status(400).json({ error: 'invalid_worker_status_update' });
    }
    const db = getDb();
    const cmp = db.prepare('SELECT * FROM complaints WHERE id = ?').get(complaintId) as Record<string, unknown> | undefined;
    if (!cmp) return res.status(404).json({ error: 'complaint_not_found' });
    if (
      !assertWorkerTaskAccess(req.user!, {
        assigned_worker_id: cmp.assigned_worker_id ? String(cmp.assigned_worker_id) : null,
        department_id: cmp.department_id ? String(cmp.department_id) : null,
      })
    ) {
      return res.status(403).json({ error: 'not_assigned_to_worker' });
    }
    const now = nowIso();
    db.prepare("UPDATE complaints SET status = 'in_progress', updated_at = ? WHERE id = ?").run(now, complaintId);
    db.prepare('INSERT INTO complaint_events (id, complaint_id, actor_id, event_type, message_key, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      uuid(), complaintId, req.user!.id, 'status_changed', 'status.in_progress', JSON.stringify({ status: 'in_progress' }), now
    );
    broadcast(`ticket:${complaintId}`, { type: 'status_changed', status: 'in_progress' });
    res.json({ ok: true, status: 'in_progress' });
  });

  router.post('/operations/worker/proof', requirePermission('worker:proof_upload'), asyncHandler(async (req, res) => {
    const { complaintId, photoDataUrl, lat, lng, capturedAt, deviceInfo } = req.body as {
      complaintId: string;
      photoDataUrl: string;
      lat: number;
      lng: number;
      capturedAt: string;
      deviceInfo?: string;
    };

    if (!complaintId || !photoDataUrl || typeof lat !== 'number' || typeof lng !== 'number' || !capturedAt) {
      return res.status(400).json({ error: 'missing_proof_fields' });
    }

    const db = getDb();
    const cmp = db.prepare('SELECT * FROM complaints WHERE id = ?').get(complaintId) as Record<string, unknown> | undefined;
    if (!cmp) return res.status(404).json({ error: 'complaint_not_found' });

    if (
      !assertWorkerTaskAccess(req.user!, {
        assigned_worker_id: cmp.assigned_worker_id ? String(cmp.assigned_worker_id) : null,
        department_id: cmp.department_id ? String(cmp.department_id) : null,
      })
    ) {
      logSecurityAudit(req.user!.id, 'authz_denied', 'complaint', complaintId, { reason: 'not_assigned_to_worker' });
      return res.status(403).json({ error: 'not_assigned_to_worker' });
    }

    if (!canTransitionComplaint(String(cmp.status), 'citizen_verification')) {
      return res.status(400).json({ error: 'invalid_status_transition', currentStatus: cmp.status });
    }

    const maxDist = Number(readAppConfigString('proof_max_distance_meters', String(APP_CONFIG.proofMaxDistanceMeters))) || APP_CONFIG.proofMaxDistanceMeters;
    const maxAge = Number(readAppConfigString('proof_max_age_minutes', String(APP_CONFIG.proofMaxAgeMinutes))) || APP_CONFIG.proofMaxAgeMinutes;
    const validation = validateClosureProof({
      complaintLocation: { lat: Number(cmp.lat), lng: Number(cmp.lng) },
      proofLocation: { lat, lng },
      capturedAtIso: capturedAt,
      maxDistanceMeters: maxDist,
      maxAgeMinutes: maxAge,
    });

    if (!validation.valid) {
      return res.status(400).json({
        error: 'proof_validation_failed',
        reason: validation.reason,
        distanceMeters: validation.distanceMeters,
        maxDistanceMeters: maxDist,
        ageMinutes: validation.ageMinutes,
      });
    }

    const beforeMedia = db
      .prepare("SELECT data_url FROM complaint_media WHERE complaint_id = ? AND media_type = 'image' LIMIT 1")
      .get(complaintId) as { data_url?: string } | undefined;
    const visionCheck = await compareBeforeAfterPhotos({
      beforeDataUrl: beforeMedia?.data_url || null,
      afterDataUrl: photoDataUrl,
      complaintTitle: String(cmp.title || ''),
      distanceMeters: validation.distanceMeters,
    });

    const now = nowIso();
    const proofId = uuid();
    withTransaction(db, () => {
      db.prepare(
        `INSERT INTO proofs (id, complaint_id, worker_id, photo_data_url, lat, lng, distance_meters, captured_at, device_info, ai_advisory_verdict, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        proofId, complaintId, req.user!.id, photoDataUrl, lat, lng, validation.distanceMeters, capturedAt,
        deviceInfo || 'In-App Geotagged Camera', visionCheck.verdict, now
      );

      db.prepare("UPDATE complaints SET status = 'citizen_verification', updated_at = ? WHERE id = ?").run(now, complaintId);
      db.prepare('INSERT INTO complaint_events (id, complaint_id, actor_id, event_type, message_key, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        uuid(), complaintId, req.user!.id, 'proof_uploaded', 'timeline.proof_uploaded',
        JSON.stringify({ distance_meters: validation.distanceMeters }), now
      );

      db.prepare('INSERT INTO notifications (id, user_id, title_key, body_key, params_json, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
        uuid(), String(cmp.citizen_id), 'notif.verify_ready_title', 'notif.verify_ready_body', JSON.stringify({ ticket_id: cmp.ticket_id }), now
      );
      const supporters = db.prepare('SELECT user_id FROM complaint_supports WHERE complaint_id = ?').all(complaintId) as Array<{ user_id: string }>;
      for (const s of supporters) {
        if (s.user_id !== String(cmp.citizen_id)) {
          db.prepare('INSERT INTO notifications (id, user_id, title_key, body_key, params_json, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
            uuid(), s.user_id, 'notif.verify_ready_title', 'notif.verify_ready_body', JSON.stringify({ ticket_id: cmp.ticket_id }), now
          );
        }
      }
      syncMergedChildren(db, complaintId, 'citizen_verification', now, broadcast);
    });

    const citizen = db
      .prepare('SELECT phone, preferred_lang FROM users WHERE id = ?')
      .get(String(cmp.citizen_id)) as { phone: string; preferred_lang: string | null } | undefined;
    if (citizen?.phone) {
      void sendSmsAsync({
        phone: citizen.phone,
        body: `NagarSeva [${cmp.ticket_id}] Work completed with geotagged proof. Open app to verify & rate.`,
        lang: (citizen.preferred_lang || 'en') as SupportedLang,
        dltTemplateId: 'DLT-NS-VER-01',
      });
    }

    broadcast(`ticket:${complaintId}`, { type: 'proof_uploaded', status: 'citizen_verification' });
    res.json({ ok: true, proofId, distanceMeters: validation.distanceMeters, status: 'citizen_verification', aiAdvisory: visionCheck });
  }));

  router.post('/operations/citizen/verify', requireAuth, (req, res) => {
    const { complaintId, confirmed, stars, tags = [], comment = '' } = req.body as {
      complaintId: string;
      confirmed: boolean;
      stars?: number;
      tags?: string[];
      comment?: string;
    };

    const db = getDb();
    const cmp = db
      .prepare('SELECT c.*, cat.base_points FROM complaints c JOIN categories cat ON cat.id = c.category_id WHERE c.id = ?')
      .get(complaintId) as Record<string, unknown> | undefined;
    if (!cmp) return res.status(404).json({ error: 'complaint_not_found' });
    if (String(cmp.citizen_id) !== req.user!.id && !['admin', 'super_admin'].includes(req.user!.role)) {
      logSecurityAudit(req.user!.id, 'authz_denied', 'complaint', complaintId, { reason: 'only_reporter_can_verify' });
      return res.status(403).json({ error: 'only_reporter_can_verify' });
    }
    const targetStatus = confirmed ? 'resolved' : 'reopened';
    if (!canTransitionComplaint(String(cmp.status), targetStatus)) {
      return res.status(400).json({ error: 'complaint_not_awaiting_verification', currentStatus: cmp.status });
    }

    const now = nowIso();
    if (confirmed) {
      withTransaction(db, () => {
        db.prepare("UPDATE complaints SET status = 'resolved', resolved_at = ?, updated_at = ? WHERE id = ?").run(now, now, complaintId);
        db.prepare('INSERT INTO complaint_events (id, complaint_id, actor_id, event_type, message_key, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
          uuid(), complaintId, req.user!.id, 'resolved', 'timeline.resolved', JSON.stringify({ stars: stars || 5 }), now
        );

        awardPoints(String(cmp.citizen_id), Number(cmp.base_points) * 2, 'points.complaint_resolved', 'complaint', complaintId);
        awardPoints(req.user!.id, 5, 'points.confirmation_given', 'complaint', complaintId);

        if (cmp.assigned_worker_id) {
          const totalMs = Number(cmp.sla_hours) * 3600 * 1000;
          const elapsedMs = Date.now() - Date.parse(String(cmp.created_at));
          const earlyBonus = elapsedMs <= totalMs * 0.5 ? 40 : Date.now() <= Date.parse(String(cmp.sla_due_at)) ? 15 : 0;
          const starVal = Math.min(5, Math.max(1, Number(stars || 5)));
          const ratingBonus = (starVal - 2) * 10;
          awardPoints(String(cmp.assigned_worker_id), 50 + earlyBonus + ratingBonus, 'points.worker_resolution', 'complaint', complaintId);

          db.prepare('INSERT OR REPLACE INTO ratings (id, complaint_id, citizen_id, worker_id, stars, tags_json, comment, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
            uuid(), complaintId, req.user!.id, String(cmp.assigned_worker_id), starVal, JSON.stringify(tags), comment, now
          );
        }

        recomputeBadgesForUser(String(cmp.citizen_id));
        syncMergedChildren(db, complaintId, 'resolved', now, broadcast);
      });
      broadcast(`ticket:${complaintId}`, { type: 'resolved', status: 'resolved' });
      return res.json({ status: 'resolved', pointsAwarded: Number(cmp.base_points) * 2 + 5 });
    }

    const shorterHours = Math.max(4, Math.round(Number(cmp.sla_hours) / 2));
    const seniorOfficer = db.prepare("SELECT id FROM users WHERE role IN ('dept_officer','admin') ORDER BY role LIMIT 1").get() as
      | { id: string }
      | undefined;

    withTransaction(db, () => {
      db.prepare(
        "UPDATE complaints SET status = 'reopened', sla_due_at = ?, escalation_level = escalation_level + 1, assigned_officer_id = COALESCE(?, assigned_officer_id), delay_reason = ?, updated_at = ? WHERE id = ?"
      ).run(hoursFromNowIso(shorterHours), seniorOfficer?.id || null, comment || 'Citizen reported issue still unresolved', now, complaintId);

      db.prepare('INSERT INTO complaint_events (id, complaint_id, actor_id, event_type, message_key, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        uuid(), complaintId, req.user!.id, 'reopened', 'timeline.reopened', JSON.stringify({ reason: comment }), now
      );

      if (cmp.assigned_worker_id) {
        awardPoints(String(cmp.assigned_worker_id), -50, 'points.reopened_penalty', 'complaint', complaintId);
        db.prepare('UPDATE users SET strikes_count = strikes_count + 1, updated_at = ? WHERE id = ?').run(now, String(cmp.assigned_worker_id));
      }
      syncMergedChildren(db, complaintId, 'reopened', now, broadcast);
    });

    broadcast(`ticket:${complaintId}`, { type: 'reopened', status: 'reopened' });
    res.json({ status: 'reopened', newSlaHours: shorterHours });
  });

  router.get('/operations/officer/queue', requireRole('dept_officer', 'admin', 'super_admin'), (_req, res) => {
    const db = getDb();
    const complaints = db
      .prepare(
        `SELECT c.*, cat.name_en as category_name, w.name as ward_name, wk.full_name as worker_name
         FROM complaints c
         LEFT JOIN categories cat ON cat.id = c.category_id
         LEFT JOIN wards w ON w.id = c.ward_id
         LEFT JOIN users wk ON wk.id = c.assigned_worker_id
         WHERE c.status NOT IN ('resolved','merged','fake_rejected')
         ORDER BY c.priority_score DESC`
      )
      .all();
    const workers = db.prepare("SELECT id, username, full_name, department_id, ward_id FROM users WHERE role = 'worker' AND account_state = 'approved'").all();
    res.json({ complaints, workers });
  });

  router.post('/operations/officer/assign', requireRole('dept_officer', 'admin', 'super_admin'), (req, res) => {
    const { complaintId, workerId, delayReason, pauseSla, pauseReason } = req.body as {
      complaintId: string;
      workerId?: string;
      delayReason?: string;
      pauseSla?: boolean;
      pauseReason?: string;
    };
    const db = getDb();
    const cmp = db.prepare('SELECT id, status FROM complaints WHERE id = ?').get(complaintId) as { id: string; status: string } | undefined;
    if (!cmp) return res.status(404).json({ error: 'complaint_not_found' });
    if (['resolved', 'merged', 'fake_rejected'].includes(cmp.status)) {
      return res.status(400).json({ error: 'complaint_already_closed' });
    }
    if (typeof pauseSla === 'boolean' && pauseSla && !pauseReason?.trim()) {
      return res.status(400).json({ error: 'pause_reason_required' });
    }
    const now = nowIso();
    withTransaction(db, () => {
      if (workerId) {
        db.prepare("UPDATE complaints SET assigned_worker_id = ?, status = 'assigned', updated_at = ? WHERE id = ?").run(workerId, now, complaintId);
        db.prepare('INSERT INTO complaint_events (id, complaint_id, actor_id, event_type, message_key, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
          uuid(), complaintId, req.user!.id, 'reassigned', 'timeline.assigned', JSON.stringify({ workerId }), now
        );
      }
      if (typeof delayReason === 'string') {
        db.prepare('UPDATE complaints SET delay_reason = ?, updated_at = ? WHERE id = ?').run(delayReason, now, complaintId);
      }
      if (typeof pauseSla === 'boolean') {
        db.prepare('UPDATE complaints SET sla_paused = ?, sla_pause_reason = ?, updated_at = ? WHERE id = ?').run(
          pauseSla ? 1 : 0, pauseSla ? pauseReason!.trim() : null, now, complaintId
        );
      }
    });
    if (workerId) {
      const assignedCmp = db
        .prepare(
          `SELECT c.ticket_id, c.title, c.description, c.address, c.sla_hours, c.priority_band,
                  cat.name_en as category_name, COALESCE(w.name, 'Indore Ward') as ward_name
           FROM complaints c
           LEFT JOIN categories cat ON cat.id = c.category_id
           LEFT JOIN wards w ON w.id = c.ward_id
           WHERE c.id = ?`
        )
        .get(complaintId) as Record<string, unknown> | undefined;
      if (assignedCmp) {
        void dispatchWorkerAssignmentNotifications({
          workerId,
          ticketId: String(assignedCmp.ticket_id),
          title: String(assignedCmp.title),
          description: String(assignedCmp.description || ''),
          categoryName: String(assignedCmp.category_name || 'Civic'),
          wardName: String(assignedCmp.ward_name || 'Ward'),
          address: assignedCmp.address ? String(assignedCmp.address) : null,
          slaHours: Number(assignedCmp.sla_hours || 24),
          priorityBand: String(assignedCmp.priority_band || 'medium'),
        });
      }
    }
    res.json({ updated: true });
  });

  router.post('/operations/officer/merge', requireRole('dept_officer', 'admin', 'super_admin'), (req, res) => {
    const { masterId, duplicateId } = req.body as { masterId: string; duplicateId: string };
    if (!masterId || !duplicateId || masterId === duplicateId) {
      return res.status(400).json({ error: 'invalid_merge_ids' });
    }
    const db = getDb();
    const master = db.prepare('SELECT id, status FROM complaints WHERE id = ?').get(masterId) as { id: string; status: string } | undefined;
    const dup = db.prepare('SELECT id, status FROM complaints WHERE id = ?').get(duplicateId) as { id: string; status: string } | undefined;
    if (!master || !dup) return res.status(404).json({ error: 'complaint_not_found' });
    if (!canTransitionComplaint(dup.status, 'merged')) {
      return res.status(400).json({ error: 'invalid_status_transition', currentStatus: dup.status });
    }

    const now = nowIso();
    withTransaction(db, () => {
      db.prepare("UPDATE complaints SET status = 'merged', master_complaint_id = ?, updated_at = ? WHERE id = ?").run(masterId, now, duplicateId);
      db.prepare('UPDATE complaints SET supporters_count = supporters_count + 1, updated_at = ? WHERE id = ?').run(now, masterId);
      db.prepare('INSERT INTO complaint_events (id, complaint_id, actor_id, event_type, message_key, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        uuid(), masterId, req.user!.id, 'merged', 'timeline.merged', JSON.stringify({ duplicateId }), now
      );
    });
    res.json({ merged: true, masterId, duplicateId });
  });

  // ---------------- WATER TANKER, SMART BATCHING & CRISIS / AGRI (F6, F7) ----------------
  router.get('/water/orders', requireAuth, (req, res) => {
    const db = getDb();
    const canViewAll = canPerform(req.user, 'water:view_all');
    const rawOrders = (
      canViewAll
        ? db.prepare(
            `SELECT o.*, w.name as ward_name, t.trip_code, tk.registration_no as tanker_reg, tk.driver_name, tk.current_lat as tanker_lat, tk.current_lng as tanker_lng
             FROM tanker_orders o
             LEFT JOIN wards w ON w.id = o.ward_id
             LEFT JOIN tanker_trips t ON t.id = o.trip_id
             LEFT JOIN tankers tk ON tk.id = t.tanker_id
             ORDER BY o.created_at DESC`
          ).all()
        : db
            .prepare(
              `SELECT o.*, w.name as ward_name, t.trip_code, tk.registration_no as tanker_reg, tk.driver_name, tk.current_lat as tanker_lat, tk.current_lng as tanker_lng
               FROM tanker_orders o
               LEFT JOIN wards w ON w.id = o.ward_id
               LEFT JOIN tanker_trips t ON t.id = o.trip_id
               LEFT JOIN tankers tk ON tk.id = t.tanker_id
               WHERE o.citizen_id = ?
               ORDER BY o.created_at DESC`
            )
            .all(req.user!.id)
    ) as Array<Record<string, unknown>>;

    const orders: Array<Record<string, unknown>> = rawOrders.map((o) => {
      const isOwner = String(o.citizen_id) === req.user!.id;
      const qrToken = isOwner || canViewAll
        ? `QR-${String(o.order_code)}-${crypto
            .createHmac('sha256', getSecretKey())
            .update(`${String(o.id)}:${String(o.delivery_otp)}`)
            .digest('hex')
            .slice(0, 10)
            .toUpperCase()}`
        : undefined;
      return {
        ...o,
        phone: isOwner ? o.phone : maskPhone(String(o.phone || '')),
        delivery_otp: isOwner ? o.delivery_otp : '****',
        delivery_qr_token: qrToken,
      };
    });

    if (!canViewAll) {
      const ownTripIds = Array.from(new Set(orders.map((o) => o.trip_id).filter(Boolean).map(String)));
      const ownTrips = ownTripIds.length
        ? db
            .prepare(
              `SELECT t.*, tk.registration_no, tk.capacity_litres, tk.driver_name, tk.current_lat, tk.current_lng
               FROM tanker_trips t
               JOIN tankers tk ON tk.id = t.tanker_id
               WHERE t.id IN (${ownTripIds.map(() => '?').join(',')})
               ORDER BY t.created_at DESC`
            )
            .all(...ownTripIds)
        : [];
      const ownTankerIds = Array.from(new Set((ownTrips as Array<Record<string, unknown>>).map((t) => String(t.tanker_id))));
      const ownTankers = ownTankerIds.length
        ? db
            .prepare(
              `SELECT id, registration_no, driver_name, capacity_litres, current_lat, current_lng, status
               FROM tankers WHERE id IN (${ownTankerIds.map(() => '?').join(',')})`
            )
            .all(...ownTankerIds)
        : [];
      return res.json({ orders, tankers: ownTankers, trips: ownTrips });
    }

    const tankers = db.prepare('SELECT id, registration_no, driver_name, capacity_litres, depot_lat, depot_lng, current_lat, current_lng, status FROM tankers').all();
    const trips = db
      .prepare(
        `SELECT t.*, tk.registration_no, tk.capacity_litres, tk.driver_name, tk.current_lat, tk.current_lng
         FROM tanker_trips t
         JOIN tankers tk ON tk.id = t.tanker_id
         ORDER BY t.created_at DESC`
      )
      .all();
    res.json({ orders, tankers, trips });
  });

  router.post('/water/orders', requirePermission('water:order'), (req, res) => {
    const {
      quantityLitres = 5000,
      purpose = 'drinking',
      urgency = 'normal',
      preferredSlot = 'Morning 07:00-09:00',
      lat,
      lng,
      address,
      landmark = '',
      floorNotes = '',
      citizenName,
      phone,
    } = req.body as {
      quantityLitres: number;
      purpose: string;
      urgency: 'normal' | 'urgent' | 'emergency';
      preferredSlot: string;
      lat: number;
      lng: number;
      address: string;
      landmark?: string;
      floorNotes?: string;
      citizenName?: string;
      phone?: string;
    };

    if (!address?.trim() || typeof lat !== 'number' || typeof lng !== 'number') {
      return res.status(400).json({ error: 'address_and_coordinates_required' });
    }
    const maxLitres = Number(readAppConfigString('max_tanker_litres_per_order', '10000')) || 10000;
    const qty = Number(quantityLitres);
    if (!Number.isFinite(qty) || qty < 500 || qty > maxLitres) {
      return res.status(400).json({ error: 'invalid_tanker_quantity', maxLitres });
    }

    const db = getDb();
    const ward = resolveWardFromLatLng(lat, lng);
    const wciRow = db.prepare('SELECT wci FROM water_crisis_scores WHERE ward_id = ?').get(ward.id) as { wci: number } | undefined;
    const isCrisisWard = (wciRow?.wci || 0) >= 60;
    const paymentMode = isCrisisWard || purpose === 'drinking' ? 'free_municipal' : 'subsidised_upi_test';
    const amountInr = paymentMode === 'free_municipal' ? 0 : Math.round((qty / 1000) * 80);

    const id = uuid();
    const orderCode = `WT-${APP_CONFIG.defaultCityCode}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const deliveryOtp = String(crypto.randomInt(1000, 10000));
    const now = nowIso();

    const created = withTransaction(db, () => {
      db.prepare(
        `INSERT INTO tanker_orders (id, order_code, citizen_id, citizen_name, phone, ward_id, quantity_litres, purpose, urgency, preferred_slot, lat, lng, address, landmark, floor_notes, payment_mode, amount_inr, status, delivery_otp, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'placed', ?, ?, ?)`
      ).run(
        id, orderCode, req.user!.id, citizenName || req.user!.full_name, phone || req.user!.phone, ward.id,
        qty, purpose, urgency, preferredSlot, lat, lng, address.trim(), landmark, floorNotes,
        paymentMode, amountInr, deliveryOtp, now, now
      );
      return db.prepare('SELECT * FROM tanker_orders WHERE id = ?').get(id);
    });

    const tpl = renderSmsTemplate('tanker_update', req.user!.preferred_lang, {
      orderCode,
      litres: qty,
      status: 'placed',
      otp: deliveryOtp,
    });
    void sendSmsAsync({
      phone: phone || req.user!.phone,
      body: tpl.body,
      lang: req.user!.preferred_lang,
      dltTemplateId: tpl.dltTemplateId,
    });

    res.status(201).json({ order: created });
  });

  router.post('/water/run-batch', requirePermission('water:batch_dispatch'), async (req, res) => {
    const db = getDb();
    const pending = db
      .prepare("SELECT id, order_code, ward_id, lat, lng, quantity_litres, urgency, created_at, address, citizen_name FROM tanker_orders WHERE status IN ('placed','accepted') AND trip_id IS NULL")
      .all() as Array<{
      id: string;
      order_code: string;
      ward_id: string;
      lat: number;
      lng: number;
      quantity_litres: number;
      urgency: 'normal' | 'urgent' | 'emergency';
      created_at: string;
      address: string;
      citizen_name: string;
    }>;

    const tankers = db.prepare("SELECT id, registration_no, capacity_litres, depot_lat, depot_lng FROM tankers WHERE status != 'maintenance'").all() as Array<{
      id: string;
      registration_no: string;
      capacity_litres: number;
      depot_lat: number;
      depot_lng: number;
    }>;

    const batchResult = batchWaterTankerOrders(
      pending.map((o) => ({
        id: o.id,
        orderCode: o.order_code,
        wardId: o.ward_id,
        lat: o.lat,
        lng: o.lng,
        quantityLitres: o.quantity_litres,
        urgency: o.urgency,
        createdAtIso: o.created_at,
        address: o.address,
        citizenName: o.citizen_name,
      })),
      tankers.map((t) => ({
        id: t.id,
        registrationNo: t.registration_no,
        capacityLitres: t.capacity_litres,
        depotLat: t.depot_lat,
        depotLng: t.depot_lng,
      }))
    );

    const now = nowIso();
    const tankerById = new Map(tankers.map((t) => [t.id, t]));
    const optimizedTrips = await Promise.all(
      batchResult.trips.map((trip) => {
        const t = tankerById.get(trip.tankerId);
        return optimizeTripWithOsrm({ lat: t?.depot_lat ?? 22.7196, lng: t?.depot_lng ?? 75.8577 }, trip);
      })
    );
    batchResult.trips = optimizedTrips;
    const broadcasts: Array<{ orderId: string; tripCode: string; etaMinutes: number; neighbors: number }> = [];

    withTransaction(db, () => {
      for (const trip of batchResult.trips) {
        const tripId = uuid();
        const tripCode = `TRIP-${APP_CONFIG.defaultCityCode}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
        db.prepare(
          "INSERT INTO tanker_trips (id, trip_code, tanker_id, total_litres, is_batched, stops_count, estimated_distance_km, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'dispatched', ?)"
        ).run(tripId, tripCode, trip.tankerId, trip.totalLitres, trip.isBatched ? 1 : 0, trip.routeStops.length, trip.estimatedDistanceKm, now);

        db.prepare("UPDATE tankers SET status = 'on_trip' WHERE id = ?").run(trip.tankerId);

        for (const stop of trip.routeStops) {
          const neighbors = Math.max(0, trip.routeStops.length - 1);
          db.prepare(
            "UPDATE tanker_orders SET status = 'dispatched', trip_id = ?, stop_sequence = ?, eta_minutes = ?, batched_neighbors_count = ?, updated_at = ? WHERE id = ?"
          ).run(tripId, stop.stopSequence, stop.etaMinutes, neighbors, now, stop.orderId);

          const orderRow = db.prepare('SELECT citizen_id FROM tanker_orders WHERE id = ?').get(stop.orderId) as { citizen_id: string };
          db.prepare('INSERT INTO notifications (id, user_id, title_key, body_key, params_json, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
            uuid(),
            orderRow.citizen_id,
            'notif.tanker_batched_title',
            'notif.tanker_batched_body',
            JSON.stringify({ order_code: stop.orderCode, neighbors, eta: stop.etaMinutes }),
            now
          );
          broadcasts.push({ orderId: stop.orderId, tripCode, etaMinutes: stop.etaMinutes, neighbors });
        }
      }
    });

    logSecurityAudit(req.user!.id, 'water_batch_dispatched', 'tanker_batch', null, {
      tripsAfter: batchResult.tripsAfter,
      tripsSaved: batchResult.tripsSaved,
    });
    for (const b of broadcasts) {
      broadcast(`tanker:${b.orderId}`, { type: 'trip_dispatched', tripCode: b.tripCode, etaMinutes: b.etaMinutes, neighbors: b.neighbors });
    }

    res.json({ batchResult });
  });

  router.post('/water/driver-step', requirePermission('water:driver_step'), (req, res) => {
    const { orderId } = req.body as { orderId: string };
    const db = getDb();
    const order = db
      .prepare(
        `SELECT o.*, tk.id as tanker_id, tk.current_lat, tk.current_lng
         FROM tanker_orders o
         JOIN tanker_trips t ON t.id = o.trip_id
         JOIN tankers tk ON tk.id = t.tanker_id
         WHERE o.id = ?`
      )
      .get(orderId) as Record<string, unknown> | undefined;

    if (!order) return res.status(404).json({ error: 'active_trip_not_found' });

    const nextLat = Number(order.current_lat) + (Number(order.lat) - Number(order.current_lat)) * 0.45;
    const nextLng = Number(order.current_lng) + (Number(order.lng) - Number(order.current_lng)) * 0.45;
    const dist = Math.round(haversineMeters({ lat: nextLat, lng: nextLng }, { lat: Number(order.lat), lng: Number(order.lng) }));
    const nextStatus = dist < 120 ? 'arriving' : 'dispatched';
    const nextEta = Math.max(2, Math.round((dist / 1000 / 22) * 60));

    withTransaction(db, () => {
      db.prepare('UPDATE tankers SET current_lat = ?, current_lng = ? WHERE id = ?').run(nextLat, nextLng, String(order.tanker_id));
      db.prepare('UPDATE tanker_orders SET status = ?, eta_minutes = ?, updated_at = ? WHERE id = ?').run(
        nextStatus, nextEta, nowIso(), orderId
      );
    });

    const payload = { type: 'driver_location', orderId, lat: nextLat, lng: nextLng, distanceMeters: dist, etaMinutes: nextEta, status: nextStatus };
    broadcast(`tanker:${orderId}`, payload);
    res.json(payload);
  });

  router.post('/water/deliver-confirm', requireAuth, async (req, res) => {
    const { orderId, otp, qrToken, proofPhotoUrl, deliveryLat, deliveryLng } = req.body as {
      orderId: string;
      otp?: string;
      qrToken?: string;
      proofPhotoUrl?: string;
      deliveryLat?: number;
      deliveryLng?: number;
    };
    const db = getDb();
    const order = db.prepare('SELECT * FROM tanker_orders WHERE id = ?').get(orderId) as Record<string, unknown> | undefined;
    if (!order) return res.status(404).json({ error: 'order_not_found' });

    const isOwner = String(order.citizen_id) === req.user!.id && canPerform(req.user, 'water:verify_own');
    const isStaff = canPerform(req.user, 'water:driver_step');
    if (!isOwner && !isStaff) {
      logSecurityAudit(req.user!.id, 'authz_denied', 'tanker_order', orderId, { reason: 'not_order_owner_or_staff' });
      return res.status(403).json({ error: 'forbidden_delivery_confirm' });
    }
    if (String(order.status) === 'confirmed_by_citizen') {
      return res.status(400).json({ error: 'already_confirmed' });
    }
    const expectedQr = `QR-${String(order.order_code)}-${crypto
      .createHmac('sha256', getSecretKey())
      .update(`${String(order.id)}:${String(order.delivery_otp)}`)
      .digest('hex')
      .slice(0, 10)
      .toUpperCase()}`;
    const otpMatches = Boolean(otp && String(order.delivery_otp) === String(otp).trim());
    const qrMatches = Boolean(qrToken && String(qrToken).trim().toUpperCase() === expectedQr);
    if (!otpMatches && !qrMatches) {
      return res.status(400).json({ error: 'invalid_delivery_otp' });
    }

    let storedProofUrl = '/src/assets/images/water_conservation_card_1797506912305.jpg';
    if (proofPhotoUrl) {
      if (proofPhotoUrl.startsWith('data:image/')) {
        const validated = validateComplaintImages([proofPhotoUrl]);
        const persisted = await persistMediaObject({ complaintId: orderId, mediaType: 'image', dataUrl: validated[0] });
        storedProofUrl = persisted.storedRef;
      } else {
        storedProofUrl = proofPhotoUrl;
      }
    }

    withTransaction(db, () => {
      db.prepare("UPDATE tanker_orders SET status = 'confirmed_by_citizen', delivery_proof_url = ?, eta_minutes = 0, updated_at = ? WHERE id = ?").run(
        storedProofUrl, nowIso(), orderId
      );
    });
    logSecurityAudit(req.user!.id, 'tanker_delivery_confirmed', 'tanker_order', orderId, {
      method: qrMatches ? 'qr' : 'otp',
      deliveryLat: deliveryLat ?? null,
      deliveryLng: deliveryLng ?? null,
    });
    broadcast(`tanker:${orderId}`, { type: 'delivered', status: 'confirmed_by_citizen', method: qrMatches ? 'qr' : 'otp' });
    res.json({ confirmed: true, status: 'confirmed_by_citizen', method: qrMatches ? 'qr' : 'otp', deliveryProofUrl: storedProofUrl });
  });

  router.get('/water/crisis-zones', (req, res) => {
    const db = getDb();
    const { state, city } = req.query as { state?: string; city?: string };
    const zones = db
      .prepare(
        `SELECT w.*, wcs.wci, wcs.level, wcs.complaints_30d, wcs.tanker_demand_30d, wcs.rainfall_deficit_pct,
                wcs.groundwater_depth_m, wcs.trend, wcs.top_issue, wcs.computed_at,
                ag.soil_fertility_index, ag.soil_status, ag.moisture_pct, ag.groundwater_stage, ag.rainfall_anomaly_pct,
                ag.data_source as agri_source, ag.measured_at as agri_measured_at
         FROM wards w
         JOIN water_crisis_scores wcs ON wcs.ward_id = w.id
         LEFT JOIN agri_layers ag ON ag.ward_id = w.id
         WHERE (? IS NULL OR w.state = ?) AND (? IS NULL OR w.city = ?)
         ORDER BY wcs.wci DESC`
      )
      .all(state || null, state || null, city || null, city || null);
    const history = db
      .prepare('SELECT ward_id, wci, level, recorded_date FROM wci_history ORDER BY recorded_date ASC LIMIT 90')
      .all();
    res.json({ zones, history });
  });

  router.get('/water/crisis-zones/export.csv', (_req, res) => {
    const db = getDb();
    const rows = db
      .prepare(
        `SELECT w.code, w.name, w.city, w.state, wcs.wci, wcs.level, wcs.complaints_30d, wcs.tanker_demand_30d, wcs.rainfall_deficit_pct, wcs.groundwater_depth_m, wcs.trend
         FROM wards w JOIN water_crisis_scores wcs ON wcs.ward_id = w.id ORDER BY wcs.wci DESC`
      )
      .all() as Array<Record<string, unknown>>;

    const header = 'WardCode,WardName,City,State,WCI,Level,Complaints30d,TankerDemand30d,RainfallDeficitPct,GroundwaterDepthM,Trend';
    const lines = rows.map((r) =>
      [r.code, `"${r.name}"`, r.city, r.state, r.wci, r.level, r.complaints_30d, r.tanker_demand_30d, r.rainfall_deficit_pct, r.groundwater_depth_m, r.trend].join(',')
    );
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="nagarseva-wci-report.csv"');
    res.send([header, ...lines].join('\n'));
  });

  // ---------------- AI ASSISTANT, STT/TTS & BRIEFING (F4, F16) ----------------
  router.post('/ai/chat', rateLimit(20, 60_000), asyncHandler(async (req, res) => {
    const { message, history } = req.body as { message: string; history?: Array<{ role: 'user' | 'assistant'; text: string }> };
    if (!message?.trim()) return res.status(400).json({ error: 'empty_message' });
    const result = await runCivicAgentChat({
      message: message.trim(),
      lang: req.lang || 'en',
      userId: req.user?.id || null,
      history,
    });
    res.json(result);
  }));

  router.post('/ai/describe', rateLimit(20, 60_000), asyncHandler(async (req, res) => {
    const { text } = req.body as { text: string };
    if (!text?.trim()) return res.status(400).json({ error: 'empty_text' });
    const result = await describeComplaintWithAi({ rawText: text, lang: req.lang || 'en' });
    res.json(result);
  }));

  router.post('/ai/transcribe', rateLimit(15, 60_000), asyncHandler(async (req, res) => {
    const { audioBase64, mimeType } = req.body as { audioBase64: string; mimeType: string };
    const result = await transcribeAudioWithAdapter({ audioBase64: audioBase64 || '', mimeType: mimeType || 'audio/webm', lang: req.lang || 'en' });
    res.json(result);
  }));

  router.post('/ai/tts', rateLimit(20, 60_000), asyncHandler(async (req, res) => {
    const { text } = req.body as { text: string };
    if (!text?.trim()) return res.status(400).json({ error: 'empty_text' });
    const result = await synthesizeSpeechWithAdapter({ text, lang: req.lang || 'en' });
    res.json(result);
  }));

  // ---------------- IVR & SMS WEBHOOKS & SIMULATOR (F8, GAP-004) ----------------
  router.post('/ivr/dtmf', requireVerifiedWebhook, (req, res) => {
    const { phone = '+919826011001', digit = '7', voiceText } = req.body as {
      phone?: string;
      digit?: string;
      voiceText?: string;
    };
    try {
      const result = handleIvrDtmfStep({ phone, digit, voiceText });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'invalid_ivr_input' });
    }
  });

  router.post('/ivr/outbound-verify', requireRole('dept_officer', 'admin', 'super_admin'), asyncHandler(async (req, res) => {
    const { complaintId } = req.body as { complaintId?: string };
    if (!complaintId) return res.status(400).json({ error: 'complaint_id_required' });
    const db = getDb();
    const row = db
      .prepare('SELECT c.id, c.ticket_id, u.phone, u.preferred_lang FROM complaints c JOIN users u ON u.id = c.citizen_id WHERE c.id = ?')
      .get(complaintId) as { id: string; ticket_id: string; phone: string; preferred_lang: SupportedLang } | undefined;
    if (!row) return res.status(404).json({ error: 'complaint_not_found' });
    const call = await triggerOutboundVerificationCall({
      phone: row.phone,
      complaintId: row.id,
      ticketId: row.ticket_id,
      lang: row.preferred_lang || 'en',
    });
    res.json(call);
  }));

  router.post('/ivr/verify-closure', requireAuth, (req, res) => {
    const { phone = req.user!.phone, complaintId, digit } = req.body as {
      phone?: string;
      complaintId: string;
      digit: '1' | '2';
    };
    const db = getDb();
    const cmp = db.prepare('SELECT id, citizen_id, status FROM complaints WHERE id = ?').get(complaintId) as
      | { id: string; citizen_id: string; status: string }
      | undefined;
    if (!cmp) return res.status(404).json({ error: 'complaint_not_found' });

    const isOwner = cmp.citizen_id === req.user!.id;
    const isOfficer = ['dept_officer', 'admin', 'super_admin'].includes(req.user!.role) && req.user!.account_state === 'approved';
    if (!isOwner && !isOfficer) {
      logSecurityAudit(req.user!.id, 'authz_denied', 'complaint', complaintId, { reason: 'ivr_verify_forbidden' });
      return res.status(403).json({ error: 'only_reporter_or_officer_can_verify' });
    }
    const target = digit === '1' ? 'resolved' : 'reopened';
    if (!canTransitionComplaint(cmp.status, target)) {
      return res.status(400).json({ error: 'invalid_status_transition', currentStatus: cmp.status });
    }

    const now = nowIso();
    if (digit === '1') {
      withTransaction(db, () => {
        db.prepare("UPDATE complaints SET status = 'resolved', resolved_at = ?, updated_at = ? WHERE id = ?").run(now, now, complaintId);
        db.prepare('INSERT INTO ivr_calls (id, phone, direction, lang, dtmf_path, outcome, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
          uuid(), phone, 'outbound_verify', req.lang || 'en', '1', 'Citizen confirmed resolved via IVR', now
        );
      });
      return res.json({ status: 'resolved', message: 'Confirmed fixed via IVR call.' });
    }
    withTransaction(db, () => {
      db.prepare("UPDATE complaints SET status = 'reopened', escalation_level = escalation_level + 1, delay_reason = 'Reopened via IVR verification call', updated_at = ? WHERE id = ?").run(
        now, complaintId
      );
      db.prepare('INSERT INTO ivr_calls (id, phone, direction, lang, dtmf_path, outcome, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        uuid(), phone, 'outbound_verify', req.lang || 'en', '2', 'Citizen pressed 2 -> Reopened & Escalated', now
      );
    });
    res.json({ status: 'reopened', message: 'Reopened and escalated to senior officer via IVR.' });
  });

  router.post('/sms/inbound', requireVerifiedWebhook, asyncHandler(async (req, res) => {
    const { phone = '+919826011001', text = '' } = req.body as { phone?: string; text?: string };
    const db = getDb();
    const clean = text.trim().toUpperCase();
    const lang = req.lang || 'en';
    db.prepare('INSERT INTO sms_logs (id, phone, direction, lang, body, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      uuid(), phone, 'inbound', lang, text, 'received', nowIso()
    );

    let reply = 'NagarSeva SMS keywords: STATUS <ticket_id>, TANKER, COMPLAINT <issue>, STOP, START.';
    if (clean === 'STOP') {
      setSmsOptOut(phone, true);
      return res.json({ reply: 'You have been opted out of NagarSeva non-critical SMS alerts. Reply START to resume.', optedOut: true });
    }
    if (clean === 'START') {
      setSmsOptOut(phone, false);
      reply = 'NagarSeva SMS notifications resumed for your number.';
    } else if (clean.startsWith('STATUS')) {
      const idPart = clean.replace(/^STATUS\s*/, '').trim();
      if (!idPart) {
        reply = 'Please include a ticket ID, e.g. STATUS NS-IND-2612.';
      } else {
        const row = db
          .prepare('SELECT ticket_id, status, sla_due_at FROM complaints WHERE UPPER(ticket_id) LIKE ? ORDER BY created_at DESC LIMIT 1')
          .get(`%${idPart}%`) as { ticket_id: string; status: string; sla_due_at: string } | undefined;
        reply = row ? `Ticket ${row.ticket_id}: ${row.status}. SLA: ${row.sla_due_at.slice(0, 16)}.` : 'Ticket not found.';
      }
    } else if (clean.startsWith('TANKER')) {
      reply = 'To confirm 5000L Municipal Water Tanker, reply YES or call toll-free 1800-NAGAR-SEVA.';
    } else if (clean.startsWith('COMPLAINT')) {
      reply = `Complaint keyword logged (${clean.slice(0, 40)}). Draft created—dial 1800 IVR or open app to pin location.`;
    }
    const sms = await sendSmsAsync({ phone, body: reply, lang });
    res.json({ reply, sms });
  }));

  router.post('/sms/delivery-receipt', requireRole('admin', 'super_admin'), (req, res) => {
    const { idOrProviderRef, status, error } = req.body as {
      idOrProviderRef?: string;
      status?: 'delivered' | 'failed' | 'unknown';
      error?: string;
    };
    if (!idOrProviderRef || !['delivered', 'failed', 'unknown'].includes(String(status))) {
      return res.status(400).json({ error: 'invalid_delivery_receipt' });
    }
    const updated = updateSmsDeliveryStatus({ idOrProviderRef, status: status!, error });
    res.json({ updated });
  });

  router.get('/ivr/logs', requireAuth, (req, res) => {
    const db = getDb();
    const canViewAll = canPerform(req.user, 'officer:queue');
    const calls = (
      canViewAll
        ? db.prepare('SELECT * FROM ivr_calls ORDER BY created_at DESC LIMIT 12').all()
        : db.prepare('SELECT * FROM ivr_calls WHERE phone = ? ORDER BY created_at DESC LIMIT 12').all(req.user!.phone)
    ) as Array<Record<string, unknown>>;
    const sms = (
      canViewAll
        ? db.prepare('SELECT * FROM sms_logs ORDER BY created_at DESC LIMIT 12').all()
        : db.prepare('SELECT * FROM sms_logs WHERE phone = ? ORDER BY created_at DESC LIMIT 12').all(req.user!.phone)
    ) as Array<Record<string, unknown>>;

    res.json({
      calls: calls.map((c) => ({ ...c, phone: maskPhone(String(c.phone || '')) })),
      sms: sms.map((s) => ({
        ...s,
        phone: maskPhone(String(s.phone || '')),
        body: String(s.body || '').replace(/\b\d{4,6}\b/g, '****'),
      })),
    });
  });

  // ---------------- CIVIC UTILITIES (F9, F12, F15, F16) ----------------
  router.get('/civic/helplines', (_req, res) => {
    const db = getDb();
    const helplines = db.prepare('SELECT * FROM helplines').all();
    res.json({ helplines });
  });

  router.get('/civic/near-me', asyncHandler(async (req, res) => {
    const lat = Number(req.query.lat || 22.7196);
    const lng = Number(req.query.lng || 75.8577);
    const type = String(req.query.type || 'all');
    const places = await findNearbyCivicPlaces({ lat, lng, type });
    res.json({ places });
  }));

  router.get('/civic/weather', asyncHandler(async (req, res) => {
    const lat = Number(req.query.lat || 22.7196);
    const lng = Number(req.query.lng || 75.8577);
    const city = String(req.query.city || APP_CONFIG.defaultCity).trim() || APP_CONFIG.defaultCity;
    const data = await getWeatherAndAqi(lat, lng, city);
    res.json({ weather: data });
  }));

  router.get('/civic/glance', (req, res) => {
    const db = getDb();
    const topic = String(req.query.topic || 'all');
    const schemes = db.prepare('SELECT * FROM schemes ORDER BY is_pinned DESC, last_verified_at DESC').all() as Array<Record<string, unknown>>;
    const news = db.prepare('SELECT * FROM news_items ORDER BY is_pinned DESC, published_at DESC').all() as Array<Record<string, unknown>>;
    const budget = [
      { sector: 'Water & Drainage', sharePct: 34, amountCr: 1420 },
      { sector: 'Roads & Streetlights', sharePct: 24, amountCr: 1002 },
      { sector: 'Sanitation & Solid Waste', sharePct: 21, amountCr: 877 },
      { sector: 'Parks, Health & Safety', sharePct: 12, amountCr: 501 },
      { sector: 'Digital & Governance', sharePct: 9, amountCr: 376 },
    ];
    res.json({
      schemes: topic === 'all' ? schemes : schemes.filter((s) => s.topic === topic),
      news: topic === 'all' ? news : news.filter((n) => n.topic === topic),
      budget,
      taxDeadlines: [
        { title: 'Property Tax Early-Bird Rebate (5%)', dueDate: '2026-12-31', note: 'IMC e-NagarPalika & Ward Desks' },
        { title: 'Rainwater Harvesting 6% Rebate Inspection', dueDate: '2027-03-31', note: 'Upload geo-tagged recharge pit photo' },
      ],
      dailyBriefing: readAppConfigString(
        'daily_city_briefing',
        'Indore Municipal Briefing: Smart tanker batching saved 42,000L in North Zone; Bhagirathpura & Khajrana remain Priority Crisis Wards (WCI > 80); 5% property tax rebate closes 31 Dec.'
      ),
    });
  });

  router.get('/civic/stats/public', (_req, res) => {
    const db = getDb();
    const totals = db
      .prepare(
        `SELECT COUNT(*) as total,
                SUM(CASE WHEN status IN ('submitted','verified') THEN 1 ELSE 0 END) as pending,
                SUM(CASE WHEN status IN ('assigned','in_progress','proof_uploaded','citizen_verification','reopened','escalated') THEN 1 ELSE 0 END) as ongoing,
                SUM(CASE WHEN status = 'resolved' THEN 1 ELSE 0 END) as resolved
         FROM complaints WHERE status != 'merged'`
      )
      .get() as Record<string, number>;

    const byCategory = db
      .prepare(
        `SELECT cat.name_en as category, COUNT(c.id) as total,
                SUM(CASE WHEN c.status = 'resolved' THEN 1 ELSE 0 END) as resolved
         FROM categories cat
         LEFT JOIN complaints c ON c.category_id = cat.id
         GROUP BY cat.id
         ORDER BY total DESC`
      )
      .all();

    const byWard = db
      .prepare(
        `SELECT w.name as ward, COUNT(c.id) as total,
                SUM(CASE WHEN c.status = 'resolved' THEN 1 ELSE 0 END) as resolved
         FROM wards w
         LEFT JOIN complaints c ON c.ward_id = w.id
         GROUP BY w.id`
      )
      .all();

    const tankerStats = db
      .prepare(
        `SELECT COUNT(*) as totalOrders,
                COALESCE(SUM(quantity_litres), 0) as totalLitres,
                SUM(CASE WHEN batched_neighbors_count > 0 THEN 1 ELSE 0 END) as batchedOrders
         FROM tanker_orders`
      )
      .get() as Record<string, number>;

    res.json({ totals, byCategory, byWard, tankerStats, slaCompliancePct: 86, avgResolutionHours: 14.2 });
  });

  // ---------------- GAMIFICATION & LEADERBOARDS (F17) ----------------
  router.get('/gamification/me', requireAuth, (req, res) => {
    const db = getDb();
    const points = (
      db.prepare('SELECT COALESCE(SUM(delta), 0) as total FROM points_ledger WHERE user_id = ?').get(req.user!.id) as { total: number }
    ).total;
    const ledger = db.prepare('SELECT * FROM points_ledger WHERE user_id = ? ORDER BY created_at DESC LIMIT 15').all(req.user!.id);
    const streak = db.prepare('SELECT * FROM streaks WHERE user_id = ?').get(req.user!.id);
    const badges = db
      .prepare(
        `SELECT b.*, CASE WHEN ub.id IS NOT NULL THEN 1 ELSE 0 END as earned, ub.awarded_at
         FROM badges b
         LEFT JOIN user_badges ub ON ub.badge_id = b.id AND ub.user_id = ?`
      )
      .all(req.user!.id);
    const strikes = db.prepare('SELECT * FROM strikes WHERE user_id = ? ORDER BY created_at DESC').all(req.user!.id);
    const appeals = db.prepare('SELECT * FROM appeals WHERE user_id = ? ORDER BY created_at DESC').all(req.user!.id);
    res.json({ points, ledger, streak, badges, strikes, appeals });
  });

  router.post('/gamification/streak-checkin', requireAuth, (req, res) => {
    const db = getDb();
    const istDate = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
    const row = db.prepare('SELECT * FROM streaks WHERE user_id = ?').get(req.user!.id) as
      | { current_streak: number; longest_streak: number; last_checkin_ist_date: string | null }
      | undefined;
    if (row?.last_checkin_ist_date === istDate) {
      return res.json({ alreadyCheckedIn: true, streak: row });
    }
    const next = (row?.current_streak || 0) + 1;
    const longest = Math.max(next, row?.longest_streak || 0);
    db.prepare(
      'INSERT OR REPLACE INTO streaks (user_id, current_streak, longest_streak, last_checkin_ist_date, freezes_left, updated_at) VALUES (?, ?, ?, ?, 1, ?)'
    ).run(req.user!.id, next, longest, istDate, nowIso());
    if ([3, 7, 30, 100].includes(next)) {
      awardPoints(req.user!.id, next * 5, 'points.streak_milestone', 'streak', String(next));
    }
    recomputeBadgesForUser(req.user!.id);
    res.json({ checkedIn: true, current_streak: next, longest_streak: longest });
  });

  router.get('/gamification/leaderboard', (req, res) => {
    const db = getDb();
    const rawType = String(req.query.type || 'citizen');
    const boardType = rawType === 'worker' ? 'worker' : rawType === 'team' ? 'team' : 'citizen';
    const roleFilter = boardType === 'worker' ? "u.role = 'worker'" : "u.role = 'citizen'";
    const wardId = req.query.wardId ? String(req.query.wardId) : null;
    const month = req.query.month ? String(req.query.month) : null;

    if (boardType === 'team') {
      const teamRows = db
        .prepare(
          `SELECT d.id, d.code as username, d.name_en as full_name,
                  COALESCE(SUM(pl.delta), 0) as points,
                  COUNT(DISTINCT u.id) as members_count
           FROM departments d
           LEFT JOIN users u ON u.department_id = d.id AND u.role = 'worker'
           LEFT JOIN points_ledger pl ON pl.user_id = u.id
           GROUP BY d.id
           ORDER BY points DESC`
        )
        .all() as Array<Record<string, unknown>>;
      const rankedTeams = teamRows.map((r, idx) => ({
        ...r,
        rank: idx + 1,
        monthlyTitleKey: idx === 0 ? 'leaderboard.nagar_ratna' : null,
      }));
      return res.json({ leaderboard: rankedTeams, availableMonths: [] });
    }

    if (month) {
      const snaps = db
        .prepare(
          `SELECT s.user_id as id, s.username, s.full_name, s.ward_id, w.name as ward_name, s.points, s.rank, s.title_key as monthlyTitleKey
           FROM leaderboard_snapshots s
           LEFT JOIN wards w ON w.id = s.ward_id
           WHERE s.month_key = ? AND s.board_type = ? AND (? IS NULL OR s.ward_id = ?)
           ORDER BY s.rank ASC LIMIT 20`
        )
        .all(month, boardType, wardId, wardId);
      const months = db.prepare('SELECT DISTINCT month_key FROM leaderboard_snapshots ORDER BY month_key DESC').all();
      return res.json({ leaderboard: snaps, month, availableMonths: months });
    }

    const rows = db
      .prepare(
        `SELECT u.id, u.username, u.full_name, u.role, u.ward_id, w.name as ward_name,
                COALESCE(SUM(pl.delta), 0) as points,
                (SELECT COUNT(*) FROM complaints c WHERE c.citizen_id = u.id AND c.is_fake = 0) as valid_complaints,
                (SELECT COUNT(*) FROM complaints c2 WHERE c2.assigned_worker_id = u.id AND c2.status = 'resolved') as solved_tickets
         FROM users u
         LEFT JOIN wards w ON w.id = u.ward_id
         LEFT JOIN points_ledger pl ON pl.user_id = u.id
         WHERE ${roleFilter} AND (? IS NULL OR u.ward_id = ?)
         GROUP BY u.id
         ORDER BY points DESC
         LIMIT 20`
      )
      .all(wardId, wardId);

    const ranked = (rows as Array<Record<string, unknown>>).map((r, idx) => ({
      ...r,
      rank: idx + 1,
      monthlyTitleKey:
        idx === 0 ? 'leaderboard.nagar_ratna' : idx === 1 ? 'leaderboard.nagar_shreshth' : idx === 2 ? 'leaderboard.nagar_mitra' : null,
    }));
    const months = db.prepare('SELECT DISTINCT month_key FROM leaderboard_snapshots ORDER BY month_key DESC').all();
    res.json({ leaderboard: ranked, availableMonths: months });
  });

  router.post('/gamification/appeal', requirePermission('appeal:submit_own'), (req, res) => {
    const { strikeId, message } = req.body as { strikeId: string; message: string };
    if (!strikeId || !message?.trim()) return res.status(400).json({ error: 'missing_appeal_fields' });
    const db = getDb();
    const strike = db.prepare('SELECT id, user_id FROM strikes WHERE id = ?').get(strikeId) as
      | { id: string; user_id: string }
      | undefined;
    if (!strike) return res.status(404).json({ error: 'strike_not_found' });
    if (strike.user_id !== req.user!.id) {
      logSecurityAudit(req.user!.id, 'authz_denied', 'strike', strikeId, { reason: 'not_strike_owner' });
      return res.status(403).json({ error: 'not_strike_owner' });
    }
    const pending = db.prepare("SELECT id FROM appeals WHERE strike_id = ? AND status = 'pending'").get(strikeId);
    if (pending) return res.status(409).json({ error: 'appeal_already_pending' });

    db.prepare('INSERT INTO appeals (id, strike_id, user_id, message, status, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      uuid(), strikeId, req.user!.id, message.trim(), 'pending', nowIso()
    );
    res.status(201).json({ submitted: true });
  });

  // ---------------- ADMIN GOVERNANCE, KYC QUEUE & FAKE POLICY (F2, F17) ----------------
  router.get('/admin/overview', requireRole('admin', 'super_admin', 'dept_officer'), (_req, res) => {
    const db = getDb();
    const kycQueue = db
      .prepare(
        `SELECT k.id, k.user_id, k.provider, k.doc_type, k.masked_id, k.provider_ref, k.status, k.rejection_reason,
                k.doc_mime_type, (CASE WHEN k.encrypted_doc_blob IS NOT NULL THEN 1 ELSE 0 END) as has_document, k.created_at,
                u.username, u.full_name, u.role, u.employee_id, u.department_id, u.account_state
         FROM kyc_records k
         JOIN users u ON u.id = k.user_id
         ORDER BY CASE WHEN k.status = 'pending' THEN 0 ELSE 1 END, k.created_at DESC`
      )
      .all();
    const users = db
      .prepare('SELECT id, username, full_name, role, account_state, strikes_count, ward_id, department_id, employee_id, created_at FROM users ORDER BY created_at DESC')
      .all();
    const appeals = db
      .prepare(
        `SELECT a.*, u.username, u.full_name, s.reason as strike_reason
         FROM appeals a
         JOIN users u ON u.id = a.user_id
         JOIN strikes s ON s.id = a.strike_id
         ORDER BY a.created_at DESC`
      )
      .all();
    const auditLogs = db
      .prepare(
        `SELECT al.*, u.username as actor_username
         FROM audit_logs al
         LEFT JOIN users u ON u.id = al.actor_id
         ORDER BY al.created_at DESC LIMIT 40`
      )
      .all();
    const config = db.prepare('SELECT key, value, updated_at FROM app_config ORDER BY key').all();
    res.json({ kycQueue, users, appeals, auditLogs, config });
  });

  router.get('/admin/kyc/:id/document', requirePermission('admin:kyc_decide'), (req, res) => {
    const db = getDb();
    const row = db
      .prepare('SELECT id, user_id, doc_type, masked_id, doc_mime_type, encrypted_doc_blob FROM kyc_records WHERE id = ?')
      .get(req.params.id) as
      | { id: string; user_id: string; doc_type: string; masked_id: string; doc_mime_type: string | null; encrypted_doc_blob: string | null }
      | undefined;
    if (!row) return res.status(404).json({ error: 'kyc_not_found' });
    if (!row.encrypted_doc_blob) return res.status(404).json({ error: 'kyc_document_not_available' });
    const documentDataUrl = decryptPii(row.encrypted_doc_blob);
    logSecurityAudit(req.user!.id, 'kyc_document_viewed', 'kyc', row.id, { userId: row.user_id, masked_id: row.masked_id });
    res.json({
      id: row.id,
      docType: row.doc_type,
      maskedId: row.masked_id,
      docMimeType: row.doc_mime_type,
      documentDataUrl,
    });
  });

  router.post('/admin/kyc-decide', requirePermission('admin:kyc_decide'), asyncHandler(async (req, res) => {
    const { kycId, decision, reason } = req.body as { kycId: string; decision: 'approved' | 'rejected'; reason?: string };
    if (!['approved', 'rejected'].includes(decision)) return res.status(400).json({ error: 'invalid_decision' });
    if (decision === 'rejected' && !reason?.trim()) return res.status(400).json({ error: 'rejection_reason_required' });
    const db = getDb();
    const kyc = db.prepare('SELECT * FROM kyc_records WHERE id = ?').get(kycId) as { id: string; user_id: string; masked_id: string } | undefined;
    if (!kyc) return res.status(404).json({ error: 'kyc_not_found' });

    const targetUser = db.prepare('SELECT phone, preferred_lang FROM users WHERE id = ?').get(kyc.user_id) as
      | { phone: string; preferred_lang: SupportedLang }
      | undefined;

    const now = nowIso();
    const purgeAt = computeDocPurgeIso();
    withTransaction(db, () => {
      db.prepare('UPDATE kyc_records SET status = ?, rejection_reason = ?, reviewed_by = ?, reviewed_at = ?, doc_purge_at = ? WHERE id = ?').run(
        decision, reason?.trim() || null, req.user!.id, now, purgeAt, kycId
      );
      db.prepare('UPDATE users SET account_state = ?, updated_at = ? WHERE id = ?').run(decision, now, kyc.user_id);
      db.prepare('INSERT INTO notifications (id, user_id, title_key, body_key, params_json, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
        uuid(), kyc.user_id, 'notif.kyc_update_title', decision === 'approved' ? 'notif.kyc_approved' : 'notif.kyc_rejected',
        JSON.stringify({ reason: reason?.trim() || '' }), now
      );
      logSecurityAudit(req.user!.id, `kyc_${decision}`, 'user', kyc.user_id, { masked_id: kyc.masked_id, reason: reason?.trim() || '' });
    });

    if (targetUser?.phone && !targetUser.phone.startsWith('deleted-')) {
      const userLang = targetUser.preferred_lang || 'en';
      const tpl = renderSmsTemplate(decision === 'approved' ? 'kyc_approved' : 'kyc_rejected', userLang, {
        reason: reason?.trim() || '',
      });
      await sendSmsAsync({
        phone: targetUser.phone,
        body: tpl.body,
        lang: userLang,
        dltTemplateId: tpl.dltTemplateId,
      });
    }
    res.json({ updated: true, decision, docPurgeAt: purgeAt });
  }));

  router.post('/admin/user-state', requirePermission('admin:user_state'), (req, res) => {
    const { userId, state, reason } = req.body as { userId: string; state: 'approved' | 'suspended' | 'deactivated'; reason?: string };
    if (!['approved', 'suspended', 'deactivated'].includes(state)) return res.status(400).json({ error: 'invalid_account_state' });
    const db = getDb();
    const target = db.prepare('SELECT id, role FROM users WHERE id = ?').get(userId) as { id: string; role: string } | undefined;
    if (!target) return res.status(404).json({ error: 'user_not_found' });
    if (target.role === 'super_admin' && req.user!.role !== 'super_admin') {
      logSecurityAudit(req.user!.id, 'authz_denied', 'user', userId, { reason: 'cannot_modify_super_admin' });
      return res.status(403).json({ error: 'cannot_modify_super_admin' });
    }
    const now = nowIso();
    withTransaction(db, () => {
      db.prepare('UPDATE users SET account_state = ?, updated_at = ? WHERE id = ?').run(state, now, userId);
      if (state === 'suspended' || state === 'deactivated') {
        db.prepare('UPDATE sessions SET revoked = 1 WHERE user_id = ?').run(userId);
      }
      logSecurityAudit(req.user!.id, `user_state_${state}`, 'user', userId, { reason: reason || '' });
    });
    onSessionRevoked?.();
    res.json({ updated: true });
  });

  router.patch('/admin/user-role', requirePermission('super:role_assign'), (req, res) => {
    const { userId, role, departmentId } = req.body as {
      userId: string;
      role: AuthedUser['role'];
      departmentId?: string | null;
    };
    const validRoles: AuthedUser['role'][] = ['citizen', 'worker', 'dept_officer', 'admin', 'super_admin'];
    if (!userId || !validRoles.includes(role)) return res.status(400).json({ error: 'invalid_role_payload' });
    if (userId === req.user!.id && role !== 'super_admin') {
      return res.status(400).json({ error: 'cannot_demote_self' });
    }

    const db = getDb();
    const target = db.prepare('SELECT id, role FROM users WHERE id = ?').get(userId) as { id: string; role: string } | undefined;
    if (!target) return res.status(404).json({ error: 'user_not_found' });

    const now = nowIso();
    withTransaction(db, () => {
      db.prepare('UPDATE users SET role = ?, department_id = COALESCE(?, department_id), updated_at = ? WHERE id = ?').run(
        role,
        departmentId === undefined ? null : departmentId,
        now,
        userId
      );
      logSecurityAudit(req.user!.id, 'role_changed', 'user', userId, { fromRole: target.role, toRole: role });
    });
    res.json({ updated: true, userId, role });
  });

  router.get('/admin/config', requirePermission('super:config_manage'), (_req, res) => {
    const db = getDb();
    const rows = db.prepare('SELECT key, value, updated_at FROM app_config ORDER BY key').all();
    res.json({ config: rows });
  });

  router.patch('/admin/config', requirePermission('super:config_manage'), (req, res) => {
    const { updates } = req.body as { updates: Record<string, string | number | boolean> };
    if (!updates || typeof updates !== 'object') return res.status(400).json({ error: 'invalid_config_updates' });
    const db = getDb();
    const now = nowIso();
    const applied: Record<string, string> = {};

    withTransaction(db, () => {
      const stmt = db.prepare('INSERT OR REPLACE INTO app_config (key, value, updated_at) VALUES (?, ?, ?)');
      for (const [key, val] of Object.entries(updates)) {
        if (!ALLOWED_CONFIG_KEYS.has(key)) continue;
        stmt.run(key, String(val), now);
        applied[key] = String(val);
      }
      logSecurityAudit(req.user!.id, 'config_updated', 'app_config', null, { updates: applied });
    });
    res.json({ updated: true, applied });
  });

  router.post('/admin/fake-complaint', requirePermission('officer:flag_fake'), (req, res) => {
    const { complaintId, reason } = req.body as { complaintId: string; reason: string };
    if (!complaintId || !reason?.trim()) return res.status(400).json({ error: 'reason_required' });
    const db = getDb();
    const cmp = db.prepare('SELECT id, citizen_id, ticket_id, status FROM complaints WHERE id = ?').get(complaintId) as
      | { id: string; citizen_id: string; ticket_id: string; status: string }
      | undefined;
    if (!cmp) return res.status(404).json({ error: 'complaint_not_found' });
    if (!canTransitionComplaint(cmp.status, 'fake_rejected')) {
      return res.status(400).json({ error: 'invalid_status_transition', currentStatus: cmp.status });
    }

    const now = nowIso();
    const strikeId = uuid();
    const result = withTransaction(db, () => {
      db.prepare("UPDATE complaints SET is_fake = 1, fake_reason = ?, status = 'fake_rejected', updated_at = ? WHERE id = ?").run(
        reason.trim(), now, complaintId
      );
      db.prepare('INSERT INTO strikes (id, user_id, complaint_id, issued_by, reason, points_deducted, decays_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
        strikeId, cmp.citizen_id, complaintId, req.user!.id, reason.trim(), APP_CONFIG.fakeComplaintPenaltyPoints,
        hoursFromNowIso(24 * 365), now
      );
      awardPoints(cmp.citizen_id, -APP_CONFIG.fakeComplaintPenaltyPoints, 'points.fake_complaint_penalty', 'complaint', complaintId);

      const userRow = db.prepare('SELECT strikes_count FROM users WHERE id = ?').get(cmp.citizen_id) as { strikes_count: number };
      const nextStrikes = userRow.strikes_count + 1;
      const suspendThreshold = Number(readAppConfigString('strike_suspend_threshold', String(APP_CONFIG.strikeSuspendThreshold))) || APP_CONFIG.strikeSuspendThreshold;
      let nextState = 'approved';
      let restrictedUntil: string | null = null;
      if (nextStrikes >= APP_CONFIG.strikeDeactivateThreshold) nextState = 'deactivated';
      else if (nextStrikes >= suspendThreshold) nextState = 'suspended';
      else if (nextStrikes >= APP_CONFIG.strikeWarningThreshold) restrictedUntil = hoursFromNowIso(24 * APP_CONFIG.restrictDaysOnTwoStrikes);

      db.prepare('UPDATE users SET strikes_count = ?, account_state = ?, restricted_until = COALESCE(?, restricted_until), updated_at = ? WHERE id = ?').run(
        nextStrikes, nextState, restrictedUntil, now, cmp.citizen_id
      );
      if (nextState !== 'approved') {
        db.prepare('UPDATE sessions SET revoked = 1 WHERE user_id = ?').run(cmp.citizen_id);
      }
      logSecurityAudit(req.user!.id, 'fake_complaint_strike', 'complaint', complaintId, { nextStrikes, nextState, reason });
      return { nextStrikes, nextState };
    });

    onSessionRevoked?.();
    res.json({ flagged: true, strikeId, nextStrikes: result.nextStrikes, nextState: result.nextState });
  });

  router.post('/admin/appeal-decide', requirePermission('admin:appeal_decide'), (req, res) => {
    const { appealId, decision, note } = req.body as { appealId: string; decision: 'accepted' | 'rejected'; note?: string };
    const db = getDb();
    const appeal = db.prepare('SELECT * FROM appeals WHERE id = ?').get(appealId) as
      | { id: string; user_id: string; strike_id: string }
      | undefined;
    if (!appeal) return res.status(404).json({ error: 'appeal_not_found' });

    const now = nowIso();
    withTransaction(db, () => {
      db.prepare('UPDATE appeals SET status = ?, admin_note = ?, reviewed_by = ?, reviewed_at = ? WHERE id = ?').run(
        decision, note || null, req.user!.id, now, appealId
      );
      if (decision === 'accepted') {
        db.prepare("UPDATE users SET strikes_count = MAX(0, strikes_count - 1), account_state = 'approved', restricted_until = NULL, updated_at = ? WHERE id = ?").run(
          now, appeal.user_id
        );
        awardPoints(appeal.user_id, APP_CONFIG.fakeComplaintPenaltyPoints, 'points.appeal_refund', 'appeal', appealId);
      }
      logSecurityAudit(req.user!.id, `appeal_${decision}`, 'appeal', appealId, { userId: appeal.user_id });
    });
    res.json({ updated: true, decision });
  });

  router.post('/admin/helplines', requirePermission('admin:helplines'), (req, res) => {
    const { name, number, category, city } = req.body as { name: string; number: string; category: string; city: string };
    if (!name || !number) return res.status(400).json({ error: 'missing_helpline_fields' });
    const db = getDb();
    const id = uuid();
    db.prepare('INSERT INTO helplines (id, name, number, category, city, verified_source, last_verified_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      id, name, number, category || 'emergency', city || APP_CONFIG.defaultCity, 'Admin Verified CMS', nowIso().slice(0, 10)
    );
    logSecurityAudit(req.user!.id, 'helpline_created', 'helpline', id, { name, number });
    res.status(201).json({ created: true, id });
  });

  // Admin Analytics, Unconfirmed Audit, Tanker Fleet CRUD, Glance CMS, Category SLA & Job Runner (F2, F6, F13, F16, GAP-008)
  router.get('/admin/analytics', requireRole('dept_officer', 'admin', 'super_admin'), (_req, res) => {
    const db = getDb();
    const slaSummary = db
      .prepare(
        `SELECT COUNT(*) as total,
                SUM(CASE WHEN escalation_level > 0 THEN 1 ELSE 0 END) as breached,
                SUM(CASE WHEN status = 'resolved' AND unconfirmed_auto_resolved = 0 THEN 1 ELSE 0 END) as citizen_confirmed,
                SUM(CASE WHEN unconfirmed_auto_resolved = 1 THEN 1 ELSE 0 END) as unconfirmed_auto
         FROM complaints WHERE status != 'merged'`
      )
      .get();
    const workerPerf = db
      .prepare(
        `SELECT u.id, u.username, u.full_name, u.department_id,
                (SELECT COUNT(*) FROM complaints c WHERE c.assigned_worker_id = u.id AND c.status = 'resolved') as solved,
                (SELECT COUNT(*) FROM complaints c2 WHERE c2.assigned_worker_id = u.id AND c2.status = 'reopened') as reopened,
                (SELECT COALESCE(ROUND(AVG(r.stars), 2), 0) FROM ratings r WHERE r.worker_id = u.id) as avg_rating
         FROM users u WHERE u.role = 'worker'`
      )
      .all();
    const wardMetrics = db
      .prepare(
        `SELECT w.id, w.name, wcs.wci, wcs.level,
                (SELECT COUNT(*) FROM complaints c WHERE c.ward_id = w.id) as complaints_count,
                (SELECT COUNT(*) FROM tanker_orders t WHERE t.ward_id = w.id) as tanker_orders_count
         FROM wards w LEFT JOIN water_crisis_scores wcs ON wcs.ward_id = w.id ORDER BY wcs.wci DESC`
      )
      .all();
    res.json({ slaSummary, workerPerf, wardMetrics });
  });

  router.get('/admin/unconfirmed-audit', requireRole('admin', 'super_admin'), (_req, res) => {
    const db = getDb();
    const items = db
      .prepare(
        `SELECT c.id, c.ticket_id, c.title, c.status, c.resolved_at, w.name as ward_name, wk.full_name as worker_name
         FROM complaints c
         LEFT JOIN wards w ON w.id = c.ward_id
         LEFT JOIN users wk ON wk.id = c.assigned_worker_id
         WHERE c.unconfirmed_auto_resolved = 1
         ORDER BY c.resolved_at DESC LIMIT 30`
      )
      .all();
    res.json({ items });
  });

  router.patch('/admin/categories/:id/sla', requireRole('admin', 'super_admin'), (req, res) => {
    const slaHours = Number(req.body.defaultSlaHours);
    if (!Number.isFinite(slaHours) || slaHours < 1 || slaHours > 720) {
      return res.status(400).json({ error: 'invalid_sla_hours' });
    }
    const db = getDb();
    const resUpd = db.prepare('UPDATE categories SET default_sla_hours = ? WHERE id = ?').run(Math.round(slaHours), req.params.id);
    if (Number(resUpd.changes || 0) === 0) return res.status(404).json({ error: 'category_not_found' });
    logSecurityAudit(req.user!.id, 'category_sla_updated', 'category', req.params.id, { defaultSlaHours: Math.round(slaHours) });
    res.json({ updated: true, defaultSlaHours: Math.round(slaHours) });
  });

  router.post('/admin/departments', requireRole('admin', 'super_admin'), (req, res) => {
    const { code, nameEn, nameKey } = req.body as { code?: string; nameEn?: string; nameKey?: string };
    if (!code?.trim() || !nameEn?.trim()) return res.status(400).json({ error: 'missing_department_fields' });
    const db = getDb();
    const id = `dept-${code.trim().toLowerCase().replace(/[^a-z0-9]/g, '')}`;
    db.prepare('INSERT OR REPLACE INTO departments (id, code, name_key, name_en) VALUES (?, ?, ?, ?)').run(
      id, code.trim().toUpperCase(), nameKey?.trim() || `dept.${code.trim().toLowerCase()}`, nameEn.trim()
    );
    logSecurityAudit(req.user!.id, 'department_saved', 'department', id, { code, nameEn });
    res.status(201).json({ id, code: code.trim().toUpperCase(), nameEn: nameEn.trim() });
  });

  router.get('/admin/tankers', requireRole('dept_officer', 'admin', 'super_admin'), (_req, res) => {
    const db = getDb();
    res.json({ tankers: db.prepare('SELECT * FROM tankers ORDER BY registration_no').all() });
  });

  router.post('/admin/tankers', requireRole('dept_officer', 'admin', 'super_admin'), (req, res) => {
    const { registrationNo, driverName, driverPhone, capacityLitres = 5000, depotLat = 22.725, depotLng = 75.875 } = req.body as {
      registrationNo?: string;
      driverName?: string;
      driverPhone?: string;
      capacityLitres?: number;
      depotLat?: number;
      depotLng?: number;
    };
    if (!registrationNo?.trim() || !driverName?.trim() || !driverPhone?.trim()) {
      return res.status(400).json({ error: 'missing_tanker_fields' });
    }
    const db = getDb();
    const id = uuid();
    db.prepare(
      "INSERT INTO tankers (id, registration_no, driver_name, driver_phone, capacity_litres, depot_lat, depot_lng, current_lat, current_lng, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'available')"
    ).run(id, registrationNo.trim().toUpperCase(), driverName.trim(), driverPhone.trim(), Number(capacityLitres) || 5000, depotLat, depotLng, depotLat, depotLng);
    logSecurityAudit(req.user!.id, 'tanker_created', 'tanker', id, { registrationNo });
    res.status(201).json({ id, registrationNo: registrationNo.trim().toUpperCase() });
  });

  router.patch('/admin/tankers/:id', requireRole('dept_officer', 'admin', 'super_admin'), (req, res) => {
    const { status, driverName, driverPhone } = req.body as { status?: 'available' | 'on_trip' | 'maintenance'; driverName?: string; driverPhone?: string };
    if (status && !['available', 'on_trip', 'maintenance'].includes(status)) {
      return res.status(400).json({ error: 'invalid_tanker_status' });
    }
    const db = getDb();
    const row = db.prepare('SELECT id FROM tankers WHERE id = ?').get(req.params.id);
    if (!row) return res.status(404).json({ error: 'tanker_not_found' });
    db.prepare(
      'UPDATE tankers SET status = COALESCE(?, status), driver_name = COALESCE(?, driver_name), driver_phone = COALESCE(?, driver_phone) WHERE id = ?'
    ).run(status || null, driverName || null, driverPhone || null, req.params.id);
    logSecurityAudit(req.user!.id, 'tanker_updated', 'tanker', req.params.id, { status, driverName });
    res.json({ updated: true });
  });

  router.post('/admin/glance/scheme', requireRole('admin', 'super_admin'), (req, res) => {
    const { title, topic = 'water', summary, eligibility, howToApply = 'Apply via Municipal Portal', officialUrl = 'https://india.gov.in', sourceName, isPinned = false } =
      req.body as Record<string, unknown>;
    if (!title || !summary || !sourceName) return res.status(400).json({ error: 'missing_scheme_fields' });
    const db = getDb();
    const id = uuid();
    db.prepare(
      'INSERT INTO schemes (id, title, topic, summary, eligibility, how_to_apply, official_url, source_name, last_verified_at, is_pinned) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(id, String(title), String(topic), String(summary), String(eligibility || 'All residents'), String(howToApply), String(officialUrl), String(sourceName), nowIso().slice(0, 10), isPinned ? 1 : 0);
    logSecurityAudit(req.user!.id, 'glance_scheme_created', 'scheme', id, { title });
    res.status(201).json({ id });
  });

  router.post('/admin/glance/news', requireRole('admin', 'super_admin'), (req, res) => {
    const { title, topic = 'water', summary, sourceName, isPinned = false } = req.body as Record<string, unknown>;
    if (!title || !summary || !sourceName) return res.status(400).json({ error: 'missing_news_fields' });
    const db = getDb();
    const id = uuid();
    db.prepare('INSERT INTO news_items (id, title, topic, summary, source_name, published_at, is_pinned) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      id, String(title), String(topic), String(summary), String(sourceName), nowIso(), isPinned ? 1 : 0
    );
    logSecurityAudit(req.user!.id, 'glance_news_created', 'news_item', id, { title });
    res.status(201).json({ id });
  });

  router.get('/admin/jobs', requireRole('admin', 'super_admin'), (_req, res) => {
    const db = getDb();
    const runs = db.prepare('SELECT * FROM job_runs ORDER BY started_at DESC LIMIT 30').all();
    const deadLetters = db.prepare('SELECT * FROM job_dead_letters WHERE resolved = 0 ORDER BY created_at DESC LIMIT 20').all();
    res.json({ jobs: ALL_JOB_NAMES, runs, deadLetters });
  });

  router.post('/admin/jobs/:name/run', requireRole('admin', 'super_admin'), asyncHandler(async (req, res) => {
    const name = req.params.name as JobName;
    if (!ALL_JOB_NAMES.includes(name)) return res.status(400).json({ error: 'unknown_job_name' });
    const outcome = await runNamedJob(name, { broadcast, runKey: `manual:${name}:${Date.now()}` });
    logSecurityAudit(req.user!.id, 'job_manual_trigger', 'job', name, { status: outcome.status, itemsProcessed: outcome.itemsProcessed });
    res.json(outcome);
  }));

  // ---------------- NOTIFICATIONS ----------------
  router.get('/notifications', requireAuth, (req, res) => {
    const db = getDb();
    const items = db
      .prepare('SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 20')
      .all(req.user!.id);
    res.json({ notifications: items });
  });

  router.post('/notifications/read-all', requireAuth, (req, res) => {
    const db = getDb();
    db.prepare('UPDATE notifications SET is_read = 1 WHERE user_id = ?').run(req.user!.id);
    res.json({ ok: true });
  });

  router.get('/notifications/dispatch-logs', requireAuth, (req, res) => {
    const db = getDb();
    const isAdmin = ['admin', 'super_admin', 'dept_officer'].includes(req.user!.role);
    const emails = isAdmin
      ? db.prepare('SELECT * FROM email_logs ORDER BY created_at DESC LIMIT 25').all()
      : db.prepare('SELECT * FROM email_logs WHERE recipient_user_id = ? ORDER BY created_at DESC LIMIT 25').all(req.user!.id);
    const sms = isAdmin
      ? db.prepare('SELECT * FROM sms_logs ORDER BY created_at DESC LIMIT 25').all()
      : db.prepare('SELECT * FROM sms_logs WHERE phone = ? ORDER BY created_at DESC LIMIT 25').all(req.user!.phone);
    res.json({
      emails,
      sms,
      hasLiveGmail: hasGmailCredentials(),
      hasLiveGemini: hasLiveGeminiCredentials(),
    });
  });

  router.post('/notifications/test-dispatch', requireRole('worker', 'dept_officer', 'admin', 'super_admin'), asyncHandler(async (req, res) => {
    const db = getDb();
    const body = req.body as { workerId?: string; ticketId?: string };
    const targetWorker = body.workerId
      ? (db.prepare("SELECT id FROM users WHERE id = ? AND role = 'worker'").get(body.workerId) as { id: string } | undefined)
      : req.user!.role === 'worker'
        ? { id: req.user!.id }
        : (db.prepare("SELECT id FROM users WHERE role = 'worker' ORDER BY created_at ASC LIMIT 1").get() as { id: string } | undefined);

    if (!targetWorker) return res.status(404).json({ error: 'worker_not_found' });

    const sampleCmp = db
      .prepare(
        `SELECT c.ticket_id, c.title, c.description, c.address, c.sla_hours, c.priority_band,
                cat.name_en as category_name, COALESCE(w.name, 'Ward 12') as ward_name
         FROM complaints c
         LEFT JOIN categories cat ON cat.id = c.category_id
         LEFT JOIN wards w ON w.id = c.ward_id
         ORDER BY c.created_at DESC LIMIT 1`
      )
      .get() as Record<string, unknown> | undefined;

    const result = await dispatchWorkerAssignmentNotifications({
      workerId: targetWorker.id,
      ticketId: body.ticketId || String(sampleCmp?.ticket_id || 'NS-IND-2612-DEMO01'),
      title: String(sampleCmp?.title || 'Pothole & Drainage Inspection'),
      description: String(sampleCmp?.description || 'Priority civic repair assigned via AI Dispatch Copilot.'),
      categoryName: String(sampleCmp?.category_name || 'Roads & Streetlights'),
      wardName: String(sampleCmp?.ward_name || 'Ward 12 · Rajwada'),
      address: sampleCmp?.address ? String(sampleCmp.address) : 'Rajwada Square, Indore',
      slaHours: Number(sampleCmp?.sla_hours || 24),
      priorityBand: String(sampleCmp?.priority_band || 'high'),
    });

    res.json({ ok: true, result });
  }));

  return router;
}
