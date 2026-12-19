import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { APP_CONFIG, isProductionEnv } from './config';
import { hashPassword, maskAadhaar, encryptPii } from './crypto';
import { computeWaterCrisisIndex, computePriorityScore } from './geo';

let dbInstance: DatabaseSync | null = null;

export function getDb(): DatabaseSync {
  if (dbInstance) return dbInstance;
  const resolved = path.resolve(process.cwd(), APP_CONFIG.dbPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const db = new DatabaseSync(resolved);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  initSchema(db);
  ensureSchemaMigrations(db);
  ensureDefaultConfig(db);
  const shouldAutoSeed = process.env.AUTO_SEED === 'true' || (!isProductionEnv() && process.env.AUTO_SEED !== 'false');
  if (shouldAutoSeed) {
    seedDatabaseIfEmpty(db);
  }
  dbInstance = db;
  return db;
}

export function uuid(): string {
  return crypto.randomUUID();
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function hoursFromNowIso(hours: number): string {
  return new Date(Date.now() + hours * 3600 * 1000).toISOString();
}

export function hoursAgoIso(hours: number): string {
  return new Date(Date.now() - hours * 3600 * 1000).toISOString();
}

function initSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      full_name TEXT NOT NULL,
      phone TEXT UNIQUE NOT NULL,
      email TEXT,
      password_hash TEXT,
      role TEXT NOT NULL CHECK(role IN ('citizen','worker','dept_officer','admin','super_admin')),
      account_state TEXT NOT NULL DEFAULT 'pending_verification' CHECK(account_state IN ('pending_verification','approved','rejected','suspended','deactivated')),
      preferred_lang TEXT NOT NULL DEFAULT 'en',
      ward_id TEXT,
      department_id TEXT,
      employee_id TEXT,
      avatar_url TEXT,
      bio TEXT DEFAULT '',
      saved_addresses_json TEXT DEFAULT '[]',
      strikes_count INTEGER NOT NULL DEFAULT 0,
      restricted_until TEXT,
      suspended_until TEXT,
      dpdp_consent_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS otp_codes (
      id TEXT PRIMARY KEY,
      phone TEXT NOT NULL,
      code TEXT NOT NULL,
      purpose TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      consumed INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      refresh_token_hash TEXT NOT NULL,
      device_label TEXT NOT NULL,
      ip_address TEXT,
      expires_at TEXT NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS kyc_records (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      doc_type TEXT NOT NULL CHECK(doc_type IN ('aadhaar','pan','dl')),
      masked_id TEXT NOT NULL,
      last4 TEXT NOT NULL,
      provider_ref TEXT NOT NULL,
      encrypted_doc_meta TEXT,
      encrypted_doc_blob TEXT,
      doc_mime_type TEXT,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
      rejection_reason TEXT,
      reviewed_by TEXT,
      reviewed_at TEXT,
      doc_purge_at TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS departments (
      id TEXT PRIMARY KEY,
      code TEXT UNIQUE NOT NULL,
      name_key TEXT NOT NULL,
      name_en TEXT NOT NULL,
      head_user_id TEXT
    );

    CREATE TABLE IF NOT EXISTS wards (
      id TEXT PRIMARY KEY,
      code TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      city TEXT NOT NULL,
      state TEXT NOT NULL,
      zone_name TEXT NOT NULL,
      population INTEGER NOT NULL,
      is_vulnerable INTEGER NOT NULL DEFAULT 0,
      center_lat REAL NOT NULL,
      center_lng REAL NOT NULL,
      polygon_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS categories (
      id TEXT PRIMARY KEY,
      code TEXT UNIQUE NOT NULL,
      name_key TEXT NOT NULL,
      name_en TEXT NOT NULL,
      department_id TEXT NOT NULL,
      subcategories_json TEXT NOT NULL,
      base_priority_weight REAL NOT NULL,
      default_sla_hours INTEGER NOT NULL,
      base_points INTEGER NOT NULL,
      is_safety_or_health INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY(department_id) REFERENCES departments(id)
    );

    CREATE TABLE IF NOT EXISTS complaints (
      id TEXT PRIMARY KEY,
      ticket_id TEXT UNIQUE NOT NULL,
      client_request_key TEXT UNIQUE,
      citizen_id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      category_id TEXT NOT NULL,
      subcategory TEXT NOT NULL,
      ward_id TEXT,
      department_id TEXT NOT NULL,
      lat REAL NOT NULL,
      lng REAL NOT NULL,
      address TEXT NOT NULL,
      is_anonymous INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'submitted' CHECK(status IN ('submitted','verified','assigned','in_progress','proof_uploaded','citizen_verification','resolved','reopened','escalated','merged','fake_rejected')),
      supporters_count INTEGER NOT NULL DEFAULT 0,
      priority_score REAL NOT NULL DEFAULT 0,
      priority_band TEXT NOT NULL DEFAULT 'medium',
      sla_hours INTEGER NOT NULL,
      sla_due_at TEXT NOT NULL,
      sla_paused INTEGER NOT NULL DEFAULT 0,
      sla_pause_reason TEXT,
      delay_reason TEXT,
      escalation_level INTEGER NOT NULL DEFAULT 0,
      assigned_worker_id TEXT,
      assigned_officer_id TEXT,
      master_complaint_id TEXT,
      is_fake INTEGER NOT NULL DEFAULT 0,
      fake_reason TEXT,
      unconfirmed_auto_resolved INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      resolved_at TEXT,
      FOREIGN KEY(citizen_id) REFERENCES users(id),
      FOREIGN KEY(category_id) REFERENCES categories(id)
    );

    CREATE TABLE IF NOT EXISTS complaint_media (
      id TEXT PRIMARY KEY,
      complaint_id TEXT NOT NULL,
      media_type TEXT NOT NULL CHECK(media_type IN ('image','voice')),
      data_url TEXT NOT NULL,
      transcript TEXT,
      exif_stripped INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      FOREIGN KEY(complaint_id) REFERENCES complaints(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS complaint_supports (
      id TEXT PRIMARY KEY,
      complaint_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(complaint_id, user_id),
      FOREIGN KEY(complaint_id) REFERENCES complaints(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS complaint_events (
      id TEXT PRIMARY KEY,
      complaint_id TEXT NOT NULL,
      actor_id TEXT,
      event_type TEXT NOT NULL,
      message_key TEXT NOT NULL,
      details_json TEXT DEFAULT '{}',
      created_at TEXT NOT NULL,
      FOREIGN KEY(complaint_id) REFERENCES complaints(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS proofs (
      id TEXT PRIMARY KEY,
      complaint_id TEXT NOT NULL,
      worker_id TEXT NOT NULL,
      photo_data_url TEXT NOT NULL,
      lat REAL NOT NULL,
      lng REAL NOT NULL,
      distance_meters REAL NOT NULL,
      captured_at TEXT NOT NULL,
      device_info TEXT NOT NULL,
      ai_advisory_verdict TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(complaint_id) REFERENCES complaints(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS ratings (
      id TEXT PRIMARY KEY,
      complaint_id TEXT UNIQUE NOT NULL,
      citizen_id TEXT NOT NULL,
      worker_id TEXT,
      stars INTEGER NOT NULL CHECK(stars >= 1 AND stars <= 5),
      tags_json TEXT DEFAULT '[]',
      comment TEXT DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tankers (
      id TEXT PRIMARY KEY,
      registration_no TEXT UNIQUE NOT NULL,
      driver_name TEXT NOT NULL,
      driver_phone TEXT NOT NULL,
      capacity_litres INTEGER NOT NULL,
      depot_lat REAL NOT NULL,
      depot_lng REAL NOT NULL,
      current_lat REAL NOT NULL,
      current_lng REAL NOT NULL,
      status TEXT NOT NULL DEFAULT 'available' CHECK(status IN ('available','on_trip','maintenance'))
    );

    CREATE TABLE IF NOT EXISTS tanker_trips (
      id TEXT PRIMARY KEY,
      trip_code TEXT UNIQUE NOT NULL,
      tanker_id TEXT NOT NULL,
      total_litres INTEGER NOT NULL,
      is_batched INTEGER NOT NULL DEFAULT 0,
      stops_count INTEGER NOT NULL DEFAULT 1,
      estimated_distance_km REAL NOT NULL,
      status TEXT NOT NULL DEFAULT 'scheduled' CHECK(status IN ('scheduled','dispatched','completed')),
      created_at TEXT NOT NULL,
      FOREIGN KEY(tanker_id) REFERENCES tankers(id)
    );

    CREATE TABLE IF NOT EXISTS tanker_orders (
      id TEXT PRIMARY KEY,
      order_code TEXT UNIQUE NOT NULL,
      citizen_id TEXT NOT NULL,
      citizen_name TEXT NOT NULL,
      phone TEXT NOT NULL,
      ward_id TEXT NOT NULL,
      quantity_litres INTEGER NOT NULL,
      purpose TEXT NOT NULL,
      urgency TEXT NOT NULL CHECK(urgency IN ('normal','urgent','emergency')),
      preferred_slot TEXT NOT NULL,
      lat REAL NOT NULL,
      lng REAL NOT NULL,
      address TEXT NOT NULL,
      landmark TEXT DEFAULT '',
      floor_notes TEXT DEFAULT '',
      payment_mode TEXT NOT NULL DEFAULT 'free_municipal',
      amount_inr INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'placed' CHECK(status IN ('placed','accepted','scheduled','dispatched','arriving','delivered','confirmed_by_citizen')),
      trip_id TEXT,
      stop_sequence INTEGER,
      eta_minutes INTEGER,
      delivery_otp TEXT NOT NULL,
      delivery_proof_url TEXT,
      batched_neighbors_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS water_crisis_scores (
      id TEXT PRIMARY KEY,
      ward_id TEXT UNIQUE NOT NULL,
      wci REAL NOT NULL,
      level TEXT NOT NULL CHECK(level IN ('safe','watch','high','critical')),
      complaints_30d INTEGER NOT NULL,
      tanker_demand_30d INTEGER NOT NULL,
      rainfall_deficit_pct REAL NOT NULL,
      groundwater_depth_m REAL NOT NULL,
      trend TEXT NOT NULL CHECK(trend IN ('up','down','stable')),
      top_issue TEXT NOT NULL,
      computed_at TEXT NOT NULL,
      FOREIGN KEY(ward_id) REFERENCES wards(id)
    );

    CREATE TABLE IF NOT EXISTS agri_layers (
      id TEXT PRIMARY KEY,
      ward_id TEXT NOT NULL,
      soil_fertility_index REAL NOT NULL,
      soil_status TEXT NOT NULL,
      moisture_pct REAL NOT NULL,
      groundwater_stage TEXT NOT NULL,
      rainfall_anomaly_pct REAL NOT NULL,
      data_source TEXT NOT NULL,
      measured_at TEXT NOT NULL,
      FOREIGN KEY(ward_id) REFERENCES wards(id)
    );

    CREATE TABLE IF NOT EXISTS points_ledger (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      delta INTEGER NOT NULL,
      reason_key TEXT NOT NULL,
      ref_type TEXT,
      ref_id TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS badges (
      id TEXT PRIMARY KEY,
      code TEXT UNIQUE NOT NULL,
      track TEXT NOT NULL,
      tier TEXT NOT NULL CHECK(tier IN ('bronze','silver','gold','diamond')),
      name_key TEXT NOT NULL,
      threshold INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS user_badges (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      badge_id TEXT NOT NULL,
      awarded_at TEXT NOT NULL,
      UNIQUE(user_id, badge_id)
    );

    CREATE TABLE IF NOT EXISTS streaks (
      user_id TEXT PRIMARY KEY,
      current_streak INTEGER NOT NULL DEFAULT 0,
      longest_streak INTEGER NOT NULL DEFAULT 0,
      last_checkin_ist_date TEXT,
      freezes_left INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS strikes (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      complaint_id TEXT,
      issued_by TEXT NOT NULL,
      reason TEXT NOT NULL,
      points_deducted INTEGER NOT NULL DEFAULT 100,
      decays_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS appeals (
      id TEXT PRIMARY KEY,
      strike_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      message TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted','rejected')),
      admin_note TEXT,
      reviewed_by TEXT,
      created_at TEXT NOT NULL,
      reviewed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS helplines (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      number TEXT NOT NULL,
      category TEXT NOT NULL,
      city TEXT NOT NULL,
      verified_source TEXT NOT NULL,
      last_verified_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS schemes (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      topic TEXT NOT NULL,
      summary TEXT NOT NULL,
      eligibility TEXT NOT NULL,
      how_to_apply TEXT NOT NULL,
      official_url TEXT NOT NULL,
      source_name TEXT NOT NULL,
      last_verified_at TEXT NOT NULL,
      is_pinned INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS news_items (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      topic TEXT NOT NULL,
      summary TEXT NOT NULL,
      source_name TEXT NOT NULL,
      published_at TEXT NOT NULL,
      is_pinned INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS kb_documents (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      source_name TEXT NOT NULL,
      content TEXT NOT NULL,
      last_verified_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS kb_chunks (
      id TEXT PRIMARY KEY,
      doc_id TEXT NOT NULL,
      title TEXT NOT NULL,
      source_name TEXT NOT NULL,
      chunk_text TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      last_verified_at TEXT NOT NULL,
      FOREIGN KEY (doc_id) REFERENCES kb_documents(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS ivr_sessions (
      phone TEXT PRIMARY KEY,
      preferred_lang TEXT NOT NULL DEFAULT 'en',
      last_state TEXT NOT NULL DEFAULT 'main_menu',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ivr_calls (
      id TEXT PRIMARY KEY,
      phone TEXT NOT NULL,
      direction TEXT NOT NULL CHECK(direction IN ('inbound','outbound_verify')),
      lang TEXT NOT NULL,
      dtmf_path TEXT NOT NULL,
      transcript TEXT,
      outcome TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sms_logs (
      id TEXT PRIMARY KEY,
      phone TEXT NOT NULL,
      direction TEXT NOT NULL CHECK(direction IN ('inbound','outbound')),
      lang TEXT NOT NULL,
      provider TEXT,
      dlt_template_id TEXT,
      body TEXT NOT NULL,
      status TEXT NOT NULL,
      provider_message_id TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS sms_opt_outs (
      phone TEXT PRIMARY KEY,
      opted_out INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      title_key TEXT NOT NULL,
      body_key TEXT NOT NULL,
      params_json TEXT DEFAULT '{}',
      is_read INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS email_logs (
      id TEXT PRIMARY KEY,
      recipient_user_id TEXT,
      recipient_email TEXT NOT NULL,
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      ai_brief TEXT,
      ai_provider TEXT NOT NULL DEFAULT 'fallback',
      provider TEXT NOT NULL DEFAULT 'gmail_sandbox',
      status TEXT NOT NULL DEFAULT 'queued',
      provider_message_id TEXT,
      error_message TEXT,
      related_ticket_id TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      actor_id TEXT,
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT,
      details_json TEXT DEFAULT '{}',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS app_config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS webhook_nonces (
      nonce TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS job_runs (
      id TEXT PRIMARY KEY,
      job_name TEXT NOT NULL,
      run_key TEXT UNIQUE NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('running','succeeded','failed')),
      items_processed INTEGER NOT NULL DEFAULT 0,
      details_json TEXT DEFAULT '{}',
      error_message TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT
    );

    CREATE TABLE IF NOT EXISTS job_dead_letters (
      id TEXT PRIMARY KEY,
      job_name TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      error_message TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 1,
      resolved INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS wci_history (
      id TEXT PRIMARY KEY,
      ward_id TEXT NOT NULL,
      wci REAL NOT NULL,
      level TEXT NOT NULL,
      recorded_date TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(ward_id, recorded_date)
    );

    CREATE TABLE IF NOT EXISTS leaderboard_snapshots (
      id TEXT PRIMARY KEY,
      month_key TEXT NOT NULL,
      board_type TEXT NOT NULL CHECK(board_type IN ('citizen','worker')),
      user_id TEXT NOT NULL,
      username TEXT NOT NULL,
      full_name TEXT NOT NULL,
      ward_id TEXT,
      points INTEGER NOT NULL,
      rank INTEGER NOT NULL,
      title_key TEXT,
      created_at TEXT NOT NULL,
      UNIQUE(month_key, board_type, user_id)
    );

    CREATE INDEX IF NOT EXISTS idx_complaints_status ON complaints(status);
    CREATE INDEX IF NOT EXISTS idx_complaints_ward ON complaints(ward_id);
    CREATE INDEX IF NOT EXISTS idx_complaints_priority ON complaints(priority_score DESC);
    CREATE INDEX IF NOT EXISTS idx_ledger_user ON points_ledger(user_id);
    CREATE INDEX IF NOT EXISTS idx_orders_status ON tanker_orders(status);
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_kyc_status ON kyc_records(status);
    CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id);
  `);
}

function addColumnIfMissing(db: DatabaseSync, table: string, column: string, definition: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
  }
}

function ensureSchemaMigrations(db: DatabaseSync): void {
  addColumnIfMissing(db, 'otp_codes', 'attempts', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'kyc_records', 'encrypted_doc_blob', 'TEXT');
  addColumnIfMissing(db, 'kyc_records', 'doc_mime_type', 'TEXT');
  addColumnIfMissing(db, 'sms_logs', 'provider', 'TEXT');
  addColumnIfMissing(db, 'sms_logs', 'provider_message_id', 'TEXT');
  addColumnIfMissing(db, 'sms_logs', 'attempts', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'sms_logs', 'last_error', 'TEXT');
  addColumnIfMissing(db, 'sms_logs', 'updated_at', 'TEXT');
  addColumnIfMissing(db, 'ivr_calls', 'provider', 'TEXT');
  addColumnIfMissing(db, 'ivr_calls', 'provider_call_sid', 'TEXT');
  addColumnIfMissing(db, 'ivr_calls', 'call_status', 'TEXT');
  addColumnIfMissing(db, 'strikes', 'decayed', 'INTEGER NOT NULL DEFAULT 0');
}

function ensureDefaultConfig(db: DatabaseSync): void {
  const now = nowIso();
  const defaults: Array<[string, string]> = [
    ['require_kyc_to_file', 'true'],
    ['proof_max_distance_meters', '75'],
    ['proof_max_age_minutes', '20'],
    ['max_tanker_litres_per_order', '10000'],
    ['strike_suspend_threshold', '3'],
    ['maintenance_mode', 'false'],
  ];
  const stmt = db.prepare('INSERT OR IGNORE INTO app_config (key, value, updated_at) VALUES (?, ?, ?)');
  for (const [key, value] of defaults) {
    stmt.run(key, value, now);
  }
}

export function runSeedDatabase(db = getDb()): void {
  seedDatabaseIfEmpty(db);
}

function seedDatabaseIfEmpty(db: DatabaseSync): void {
  const existing = db.prepare('SELECT COUNT(*) as cnt FROM users').get() as { cnt: number };
  if (existing.cnt > 0) return;

  const created = nowIso();
  const demoPassHash = hashPassword('NagarSeva@2026');

  // 1. Departments
  const departments = [
    { id: 'dept-water', code: 'WATER', name_key: 'dept.water', name_en: 'Water Supply & Drainage' },
    { id: 'dept-sanitation', code: 'SANITATION', name_key: 'dept.sanitation', name_en: 'Solid Waste & Sanitation' },
    { id: 'dept-roads', code: 'ROADS', name_key: 'dept.roads', name_en: 'Roads, Footpaths & Streetlights' },
    { id: 'dept-land', code: 'LAND', name_key: 'dept.land', name_en: 'Encroachment & Town Planning' },
    { id: 'dept-safety', code: 'SAFETY', name_key: 'dept.safety', name_en: 'Public Spaces & Emergency Safety' },
    { id: 'dept-power', code: 'ELECTRICITY', name_key: 'dept.electricity', name_en: 'Electricity & DISCOM Coordination' },
    { id: 'dept-health', code: 'HEALTH', name_key: 'dept.health', name_en: 'Public Health & Vector Control' },
    { id: 'dept-tax', code: 'REVENUE', name_key: 'dept.revenue', name_en: 'Property Tax & Certificates' },
  ];
  const insertDept = db.prepare('INSERT INTO departments (id, code, name_key, name_en) VALUES (?, ?, ?, ?)');
  for (const d of departments) insertDept.run(d.id, d.code, d.name_key, d.name_en);

  // 2. Wards with real bounding polygons around Indore (22.68 - 22.76 N, 75.82 - 75.92 E)
  const wards = [
    {
      id: 'ward-1', code: 'W-01', name: 'Rajwada Heritage Ward', city: 'Indore', state: 'Madhya Pradesh',
      zone_name: 'Central Zone', population: 48500, is_vulnerable: 0, center_lat: 22.7186, center_lng: 75.8475,
      polygon: [[22.710, 75.838], [22.728, 75.838], [22.728, 75.858], [22.710, 75.858]],
    },
    {
      id: 'ward-2', code: 'W-02', name: 'Vijay Nagar Ward', city: 'Indore', state: 'Madhya Pradesh',
      zone_name: 'East Zone', population: 62300, is_vulnerable: 0, center_lat: 22.7532, center_lng: 75.8937,
      polygon: [[22.742, 75.882], [22.766, 75.882], [22.766, 75.910], [22.742, 75.910]],
    },
    {
      id: 'ward-3', code: 'W-03', name: 'Palasia Ward', city: 'Indore', state: 'Madhya Pradesh',
      zone_name: 'Central East Zone', population: 54200, is_vulnerable: 0, center_lat: 22.7244, center_lng: 75.8839,
      polygon: [[22.714, 75.872], [22.738, 75.872], [22.738, 75.898], [22.714, 75.898]],
    },
    {
      id: 'ward-4', code: 'W-04', name: 'Bhagirathpura Ward', city: 'Indore', state: 'Madhya Pradesh',
      zone_name: 'North Zone', population: 71000, is_vulnerable: 1, center_lat: 22.7425, center_lng: 75.8565,
      polygon: [[22.732, 75.844], [22.756, 75.844], [22.756, 75.872], [22.732, 75.872]],
    },
    {
      id: 'ward-5', code: 'W-05', name: 'Sudama Nagar Ward', city: 'Indore', state: 'Madhya Pradesh',
      zone_name: 'West Zone', population: 58900, is_vulnerable: 1, center_lat: 22.6952, center_lng: 75.8322,
      polygon: [[22.684, 75.818], [22.709, 75.818], [22.709, 75.848], [22.684, 75.848]],
    },
    {
      id: 'ward-6', code: 'W-06', name: 'Bhanwarkuan Ward', city: 'Indore', state: 'Madhya Pradesh',
      zone_name: 'South Zone', population: 64100, is_vulnerable: 0, center_lat: 22.6918, center_lng: 75.8676,
      polygon: [[22.680, 75.854], [22.708, 75.854], [22.708, 75.884], [22.680, 75.884]],
    },
    {
      id: 'ward-7', code: 'W-07', name: 'Khajrana Ward', city: 'Indore', state: 'Madhya Pradesh',
      zone_name: 'East Zone', population: 74500, is_vulnerable: 1, center_lat: 22.7288, center_lng: 75.9102,
      polygon: [[22.716, 75.898], [22.742, 75.898], [22.742, 75.925], [22.716, 75.925]],
    },
    {
      id: 'ward-8', code: 'W-08', name: 'Rau Semi-Urban Ward', city: 'Indore', state: 'Madhya Pradesh',
      zone_name: 'South West Zone', population: 41200, is_vulnerable: 1, center_lat: 22.6580, center_lng: 75.8150,
      polygon: [[22.642, 75.798], [22.678, 75.798], [22.678, 75.838], [22.642, 75.838]],
    },
  ];
  const insertWard = db.prepare(`
    INSERT INTO wards (id, code, name, city, state, zone_name, population, is_vulnerable, center_lat, center_lng, polygon_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const w of wards) {
    insertWard.run(
      w.id, w.code, w.name, w.city, w.state, w.zone_name, w.population, w.is_vulnerable,
      w.center_lat, w.center_lng, JSON.stringify(w.polygon.map(([lat, lng]) => ({ lat, lng })))
    );
  }

  // 3. Categories (all 11 from F3)
  const categories = [
    {
      id: 'cat-water', code: 'WATER_DRAINAGE', name_key: 'cat.water', name_en: 'Water & Drainage',
      department_id: 'dept-water',
      subcategories: ['Irregular or low supply', 'Contaminated water', 'Pipeline leak', 'Blocked drain', 'Open manhole', 'Waterlogging'],
      base_priority_weight: 30, default_sla_hours: 12, base_points: 30, is_safety_or_health: 1,
    },
    {
      id: 'cat-sanitation', code: 'SANITATION', name_key: 'cat.sanitation', name_en: 'Sanitation & Garbage',
      department_id: 'dept-sanitation',
      subcategories: ['Uncollected door-to-door waste', 'Overflowing dustbin', 'Open garbage dump', 'Dirty public toilet', 'Dead animal', 'Mosquito fogging'],
      base_priority_weight: 22, default_sla_hours: 24, base_points: 20, is_safety_or_health: 1,
    },
    {
      id: 'cat-roads', code: 'ROADS_LIGHTS', name_key: 'cat.roads', name_en: 'Roads & Streetlights',
      department_id: 'dept-roads',
      subcategories: ['Pothole', 'Damaged road', 'Broken footpath', 'Non-working streetlight', 'Missing signage'],
      base_priority_weight: 20, default_sla_hours: 48, base_points: 20, is_safety_or_health: 0,
    },
    {
      id: 'cat-encroach', code: 'ENCROACHMENT', name_key: 'cat.encroach', name_en: 'Encroachments & Land Use',
      department_id: 'dept-land',
      subcategories: ['Footpath encroachment', 'Illegal construction', 'Illegal hoarding', 'Building permission query'],
      base_priority_weight: 18, default_sla_hours: 72, base_points: 25, is_safety_or_health: 0,
    },
    {
      id: 'cat-safety', code: 'PUBLIC_SAFETY', name_key: 'cat.safety', name_en: 'Public Spaces & Safety',
      department_id: 'dept-safety',
      subcategories: ['Parks upkeep', 'Tree fall / trimming', 'Stray animals', 'Night shelter', 'Fire hazard'],
      base_priority_weight: 26, default_sla_hours: 18, base_points: 30, is_safety_or_health: 1,
    },
    {
      id: 'cat-power', code: 'ELECTRICITY', name_key: 'cat.electricity', name_en: 'Electricity (DISCOM)',
      department_id: 'dept-power',
      subcategories: ['Power cut', 'Damaged pole', 'Hanging live wires'],
      base_priority_weight: 28, default_sla_hours: 8, base_points: 25, is_safety_or_health: 1,
    },
    {
      id: 'cat-health', code: 'HEALTH_DRIVES', name_key: 'cat.health', name_en: 'Health & Vector Control',
      department_id: 'dept-health',
      subcategories: ['Stagnant water breeding', 'Dengue/Malaria fogging', 'Vaccination camp query'],
      base_priority_weight: 25, default_sla_hours: 24, base_points: 25, is_safety_or_health: 1,
    },
    {
      id: 'cat-tax', code: 'TAX_CERTS', name_key: 'cat.tax', name_en: 'Property Tax & Certificates',
      department_id: 'dept-tax',
      subcategories: ['Property tax assessment', 'Birth/Death certificate', 'Trade licence'],
      base_priority_weight: 12, default_sla_hours: 96, base_points: 15, is_safety_or_health: 0,
    },
    {
      id: 'cat-traffic', code: 'TRAFFIC', name_key: 'cat.traffic', name_en: 'Traffic & Parking',
      department_id: 'dept-roads',
      subcategories: ['Broken traffic signal', 'Illegal parking', 'Missing speed breaker'],
      base_priority_weight: 16, default_sla_hours: 48, base_points: 15, is_safety_or_health: 0,
    },
    {
      id: 'cat-pollution', code: 'POLLUTION', name_key: 'cat.pollution', name_en: 'Noise & Pollution',
      department_id: 'dept-health',
      subcategories: ['Construction dust', 'Loudspeaker noise', 'Industrial smoke'],
      base_priority_weight: 18, default_sla_hours: 36, base_points: 15, is_safety_or_health: 0,
    },
    {
      id: 'cat-other', code: 'OTHER', name_key: 'cat.other', name_en: 'Other Civic Issues',
      department_id: 'dept-safety',
      subcategories: ['General municipal query', 'Other grievance'],
      base_priority_weight: 12, default_sla_hours: 72, base_points: 15, is_safety_or_health: 0,
    },
  ];
  const insertCat = db.prepare(`
    INSERT INTO categories (id, code, name_key, name_en, department_id, subcategories_json, base_priority_weight, default_sla_hours, base_points, is_safety_or_health)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const c of categories) {
    insertCat.run(c.id, c.code, c.name_key, c.name_en, c.department_id, JSON.stringify(c.subcategories), c.base_priority_weight, c.default_sla_hours, c.base_points, c.is_safety_or_health);
  }

  // 4. Demo Users (all 5 roles + extra leaderboard citizens + pending KYC user)
  const users = [
    {
      id: 'usr-citizen-1', username: 'aarav_civic', full_name: 'Aarav Sharma', phone: '+919826011001',
      email: 'aarav.sharma@example.in', role: 'citizen', account_state: 'approved', preferred_lang: 'en',
      ward_id: 'ward-4', department_id: null, employee_id: null,
      bio: 'Active resident of Bhagirathpura. Tracking water pipelines and street safety.',
      saved_addresses: [
        { id: 'addr-1', label: 'Home - Bhagirathpura', address: '142 Sector B, Near Sai Mandir, Bhagirathpura, Indore', lat: 22.7435, lng: 75.8572, landmark: 'Opposite Sai Mandir', ward_id: 'ward-4' },
        { id: 'addr-2', label: 'Shop - Rajwada', address: '28 Khajuri Bazar Road, Rajwada, Indore', lat: 22.7186, lng: 75.8475, landmark: 'Near Gopal Mandir', ward_id: 'ward-1' },
      ],
    },
    {
      id: 'usr-citizen-2', username: 'priya_jal', full_name: 'Priya Deshmukh', phone: '+919826011002',
      email: 'priya.d@example.in', role: 'citizen', account_state: 'approved', preferred_lang: 'hi',
      ward_id: 'ward-7', department_id: null, employee_id: null,
      bio: 'Community water volunteer in Khajrana.',
      saved_addresses: [{ id: 'addr-3', label: 'Home', address: '19 Khajrana Main Rd, Indore', lat: 22.7282, lng: 75.9095, landmark: 'Near Ganesh Temple', ward_id: 'ward-7' }],
    },
    {
      id: 'usr-citizen-3', username: 'rohan_pending', full_name: 'Rohan Verma', phone: '+919826011003',
      email: 'rohan.v@example.in', role: 'citizen', account_state: 'pending_verification', preferred_lang: 'en',
      ward_id: 'ward-2', department_id: null, employee_id: null,
      bio: 'New resident awaiting KYC verification.',
      saved_addresses: [],
    },
    {
      id: 'usr-worker-1', username: 'ramesh_water', full_name: 'Ramesh Patel', phone: '+919826022001',
      email: 'ramesh.w@indoremc.in', role: 'worker', account_state: 'approved', preferred_lang: 'hi',
      ward_id: 'ward-4', department_id: 'dept-water', employee_id: 'IMC-W-409',
      bio: 'Senior Pipeline & Water Supply Technician, North Zone.',
      saved_addresses: [],
    },
    {
      id: 'usr-worker-2', username: 'suresh_swachh', full_name: 'Suresh Solanki', phone: '+919826022002',
      email: 'suresh.s@indoremc.in', role: 'worker', account_state: 'approved', preferred_lang: 'hi',
      ward_id: 'ward-3', department_id: 'dept-sanitation', employee_id: 'IMC-S-218',
      bio: 'Sanitation & Vector Control Lead, Central Zone.',
      saved_addresses: [],
    },
    {
      id: 'usr-officer-1', username: 'officer_meera', full_name: 'Meera Joshi', phone: '+919826033001',
      email: 'meera.joshi@indoremc.in', role: 'dept_officer', account_state: 'approved', preferred_lang: 'en',
      ward_id: 'ward-4', department_id: 'dept-water', employee_id: 'IMC-OFF-104',
      bio: 'Zonal Assistant Engineer — Water & Drainage.',
      saved_addresses: [],
    },
    {
      id: 'usr-admin-1', username: 'admin_vikram', full_name: 'Vikram Kulkarni', phone: '+919826044001',
      email: 'vikram.admin@nagarseva.in', role: 'admin', account_state: 'approved', preferred_lang: 'en',
      ward_id: 'ward-1', department_id: null, employee_id: 'NS-ADM-01',
      bio: 'Platform Verification & Governance Administrator.',
      saved_addresses: [],
    },
    {
      id: 'usr-super-1', username: 'super_ananya', full_name: 'Ananya Rao', phone: '+919826055001',
      email: 'ananya.super@nagarseva.in', role: 'super_admin', account_state: 'approved', preferred_lang: 'en',
      ward_id: 'ward-1', department_id: null, employee_id: 'NS-SUP-01',
      bio: 'Municipal Commissioner Digital Desk.',
      saved_addresses: [],
    },
  ];
  const insertUser = db.prepare(`
    INSERT INTO users (id, username, full_name, phone, email, password_hash, role, account_state, preferred_lang, ward_id, department_id, employee_id, bio, saved_addresses_json, dpdp_consent_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const u of users) {
    insertUser.run(
      u.id, u.username, u.full_name, u.phone, u.email, demoPassHash, u.role, u.account_state, u.preferred_lang,
      u.ward_id, u.department_id, u.employee_id, u.bio, JSON.stringify(u.saved_addresses), created, created, created
    );
  }

  // KYC records (strictly masked Aadhaar — last 4 digits only!)
  const insertKyc = db.prepare(`
    INSERT INTO kyc_records (id, user_id, provider, doc_type, masked_id, last4, provider_ref, encrypted_doc_meta, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const m1 = maskAadhaar('4821');
  insertKyc.run('kyc-1', 'usr-citizen-1', 'digilocker_mock', 'aadhaar', m1.masked, m1.last4, 'DL-REF-883920', encryptPii('Verified via DigiLocker Sandbox'), 'approved', created);
  const m2 = maskAadhaar('7319');
  insertKyc.run('kyc-2', 'usr-citizen-3', 'manual', 'aadhaar', m2.masked, m2.last4, 'MAN-REF-104812', encryptPii('Uploaded address proof image (masked)'), 'pending', created);

  // 5. Badges
  const badges = [
    { id: 'bdg-rep-1', code: 'REPORTER_BRONZE', track: 'reporter', tier: 'bronze', name_key: 'badge.reporter_bronze', threshold: 1 },
    { id: 'bdg-rep-2', code: 'REPORTER_SILVER', track: 'reporter', tier: 'silver', name_key: 'badge.reporter_silver', threshold: 5 },
    { id: 'bdg-rep-3', code: 'REPORTER_GOLD', track: 'reporter', tier: 'gold', name_key: 'badge.reporter_gold', threshold: 15 },
    { id: 'bdg-rep-4', code: 'REPORTER_DIAMOND', track: 'reporter', tier: 'diamond', name_key: 'badge.reporter_diamond', threshold: 25 },
    { id: 'bdg-sup-1', code: 'SUPPORTER_BRONZE', track: 'supporter', tier: 'bronze', name_key: 'badge.supporter_bronze', threshold: 5 },
    { id: 'bdg-wat-1', code: 'WATER_WARRIOR_BRONZE', track: 'water_warrior', tier: 'bronze', name_key: 'badge.water_warrior', threshold: 2 },
    { id: 'bdg-str-1', code: 'STREAK_7', track: 'streak', tier: 'silver', name_key: 'badge.streak_7', threshold: 7 },
    { id: 'bdg-ver-1', code: 'VERIFIER_BRONZE', track: 'verifier', tier: 'bronze', name_key: 'badge.verifier_bronze', threshold: 1 },
  ];
  const insertBadge = db.prepare('INSERT INTO badges (id, code, track, tier, name_key, threshold) VALUES (?, ?, ?, ?, ?, ?)');
  for (const b of badges) insertBadge.run(b.id, b.code, b.track, b.tier, b.name_key, b.threshold);
  db.prepare('INSERT INTO user_badges (id, user_id, badge_id, awarded_at) VALUES (?, ?, ?, ?)').run(uuid(), 'usr-citizen-1', 'bdg-rep-1', created);
  db.prepare('INSERT INTO user_badges (id, user_id, badge_id, awarded_at) VALUES (?, ?, ?, ?)').run(uuid(), 'usr-citizen-1', 'bdg-wat-1', created);
  db.prepare('INSERT INTO user_badges (id, user_id, badge_id, awarded_at) VALUES (?, ?, ?, ?)').run(uuid(), 'usr-citizen-2', 'bdg-rep-2', created);

  // Streaks & Points Ledger
  const istToday = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
  db.prepare('INSERT INTO streaks (user_id, current_streak, longest_streak, last_checkin_ist_date, freezes_left, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run('usr-citizen-1', 6, 14, istToday, 1, created);
  db.prepare('INSERT INTO streaks (user_id, current_streak, longest_streak, last_checkin_ist_date, freezes_left, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run('usr-citizen-2', 12, 18, istToday, 1, created);

  const insertLedger = db.prepare('INSERT INTO points_ledger (id, user_id, delta, reason_key, ref_type, ref_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  insertLedger.run(uuid(), 'usr-citizen-1', 50, 'points.first_complaint_bonus', 'complaint', 'cmp-1', hoursAgoIso(72));
  insertLedger.run(uuid(), 'usr-citizen-1', 30, 'points.complaint_filed', 'complaint', 'cmp-1', hoursAgoIso(72));
  insertLedger.run(uuid(), 'usr-citizen-1', 60, 'points.complaint_resolved', 'complaint', 'cmp-4', hoursAgoIso(24));
  insertLedger.run(uuid(), 'usr-citizen-2', 180, 'points.community_impact', 'complaint', 'cmp-2', hoursAgoIso(48));
  insertLedger.run(uuid(), 'usr-worker-1', 145, 'points.sla_early_resolution', 'complaint', 'cmp-4', hoursAgoIso(20));

  // 6. Seed Complaints across statuses
  const seedComplaints = [
    {
      id: 'cmp-1', ticket_id: 'NS-IND-2612-A4F91B', citizen_id: 'usr-citizen-1',
      title: 'Main water supply pipeline burst near Bhagirathpura Sector B',
      description: 'Pressurized drinking water has been leaking continuously for 6 hours near Sai Mandir chowk, causing low pressure in 40 households.',
      category_id: 'cat-water', subcategory: 'Pipeline leak', ward_id: 'ward-4', department_id: 'dept-water',
      lat: 22.7435, lng: 75.8572, address: 'Sector B Main Road, Bhagirathpura, Indore',
      status: 'in_progress', supporters_count: 14, sla_hours: 12, sla_due_at: hoursFromNowIso(5),
      assigned_worker_id: 'usr-worker-1', assigned_officer_id: 'usr-officer-1',
      delay_reason: null, escalation_level: 0, created_at: hoursAgoIso(7),
    },
    {
      id: 'cmp-2', ticket_id: 'NS-IND-2612-B8C20E', citizen_id: 'usr-citizen-2',
      title: 'Severe water contamination and foul smell in morning supply',
      description: 'Muddy and foul-smelling water coming through taps in Khajrana Block C since yesterday morning. Immediate line flushing needed.',
      category_id: 'cat-water', subcategory: 'Contaminated water', ward_id: 'ward-7', department_id: 'dept-water',
      lat: 22.7288, lng: 75.9102, address: 'Block C, Khajrana Main Rd, Indore',
      status: 'assigned', supporters_count: 27, sla_hours: 12, sla_due_at: hoursAgoIso(2),
      assigned_worker_id: 'usr-worker-1', assigned_officer_id: 'usr-officer-1',
      delay_reason: 'Awaiting chlorine testing kit and isolation valve team', escalation_level: 1, created_at: hoursAgoIso(14),
    },
    {
      id: 'cmp-3', ticket_id: 'NS-IND-2612-C19D44', citizen_id: 'usr-citizen-1',
      title: 'Open storm drain manhole near Palasia Square bus stop',
      description: 'Concrete manhole cover broken near pedestrian crossing, posing severe risk to commuters and two-wheelers at night.',
      category_id: 'cat-water', subcategory: 'Open manhole', ward_id: 'ward-3', department_id: 'dept-water',
      lat: 22.7248, lng: 75.8842, address: 'Palasia Square East Approach, Indore',
      status: 'citizen_verification', supporters_count: 9, sla_hours: 12, sla_due_at: hoursFromNowIso(3),
      assigned_worker_id: 'usr-worker-1', assigned_officer_id: 'usr-officer-1',
      delay_reason: null, escalation_level: 0, created_at: hoursAgoIso(9),
    },
    {
      id: 'cmp-4', ticket_id: 'NS-IND-2612-D72E11', citizen_id: 'usr-citizen-1',
      title: 'Overflowing community dustbin outside Rajwada Market gate',
      description: 'Garbage bin cleared and disinfected after morning market rush.',
      category_id: 'cat-sanitation', subcategory: 'Overflowing dustbin', ward_id: 'ward-1', department_id: 'dept-sanitation',
      lat: 22.7186, lng: 75.8475, address: 'Khajuri Bazar Gate, Rajwada, Indore',
      status: 'resolved', supporters_count: 6, sla_hours: 24, sla_due_at: hoursAgoIso(12),
      assigned_worker_id: 'usr-worker-2', assigned_officer_id: 'usr-officer-1',
      delay_reason: null, escalation_level: 0, created_at: hoursAgoIso(36), resolved_at: hoursAgoIso(24),
    },
    {
      id: 'cmp-5', ticket_id: 'NS-IND-2612-E51A90', citizen_id: 'usr-citizen-2',
      title: 'Dark stretch — 6 LED streetlights out on Vijay Nagar Ring Road',
      description: 'Entire service lane near Scheme 54 intersection has been dark for 3 nights.',
      category_id: 'cat-roads', subcategory: 'Non-working streetlight', ward_id: 'ward-2', department_id: 'dept-roads',
      lat: 22.7532, lng: 75.8937, address: 'Scheme 54 Service Lane, Vijay Nagar, Indore',
      status: 'verified', supporters_count: 11, sla_hours: 48, sla_due_at: hoursFromNowIso(32),
      assigned_worker_id: null, assigned_officer_id: 'usr-officer-1',
      delay_reason: null, escalation_level: 0, created_at: hoursAgoIso(16),
    },
    {
      id: 'cmp-6', ticket_id: 'NS-IND-2612-F93C07', citizen_id: 'usr-citizen-2',
      title: 'Dangling high-tension electric wire near Bhanwarkuan school crossing',
      description: 'Low-hanging spark-prone cable above footpath near coaching hub.',
      category_id: 'cat-power', subcategory: 'Hanging live wires', ward_id: 'ward-6', department_id: 'dept-power',
      lat: 22.6918, lng: 75.8676, address: 'Bhanwarkuan Main Square, Indore',
      status: 'escalated', supporters_count: 34, sla_hours: 8, sla_due_at: hoursAgoIso(6),
      assigned_worker_id: 'usr-worker-1', assigned_officer_id: 'usr-officer-1',
      delay_reason: 'DISCOM feeder shutdown clearance pending', escalation_level: 2, created_at: hoursAgoIso(14),
    },
  ];

  const insertComplaint = db.prepare(`
    INSERT INTO complaints (id, ticket_id, client_request_key, citizen_id, title, description, category_id, subcategory, ward_id, department_id, lat, lng, address, status, supporters_count, priority_score, priority_band, sla_hours, sla_due_at, delay_reason, escalation_level, assigned_worker_id, assigned_officer_id, created_at, updated_at, resolved_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertEvent = db.prepare('INSERT INTO complaint_events (id, complaint_id, actor_id, event_type, message_key, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');

  for (const c of seedComplaints) {
    const cat = categories.find((x) => x.id === c.category_id)!;
    const ward = wards.find((x) => x.id === c.ward_id)!;
    const isBreached = Date.parse(c.sla_due_at) < Date.now() && c.status !== 'resolved';
    const overdueDays = isBreached ? Math.max(0.2, (Date.now() - Date.parse(c.sla_due_at)) / 86400000) : 0;
    const { score, band } = computePriorityScore({
      baseWeight: cat.base_priority_weight,
      supportersCount: c.supporters_count,
      nearbyReportsCount: c.ward_id === 'ward-4' ? 2 : 0,
      ageDaysOverdue: overdueDays,
      isSeveritySafetyOrHealth: cat.is_safety_or_health === 1,
      isVulnerableArea: ward.is_vulnerable === 1,
      isSlaBreached: isBreached,
    });

    insertComplaint.run(
      c.id, c.ticket_id, `seed-${c.id}`, c.citizen_id, c.title, c.description, c.category_id, c.subcategory,
      c.ward_id, c.department_id, c.lat, c.lng, c.address, c.status, c.supporters_count,
      score, band, c.sla_hours, c.sla_due_at, c.delay_reason, c.escalation_level,
      c.assigned_worker_id, c.assigned_officer_id, c.created_at, created, (c as { resolved_at?: string }).resolved_at ?? null
    );

    insertEvent.run(uuid(), c.id, c.citizen_id, 'submitted', 'timeline.submitted', JSON.stringify({ ticket_id: c.ticket_id }), c.created_at);
    if (c.status !== 'submitted') {
      insertEvent.run(uuid(), c.id, 'usr-officer-1', 'verified', 'timeline.verified', '{}', c.created_at);
    }
    if (['assigned', 'in_progress', 'citizen_verification', 'resolved', 'escalated'].includes(c.status)) {
      insertEvent.run(uuid(), c.id, 'usr-officer-1', 'assigned', 'timeline.assigned', JSON.stringify({ worker: 'Ramesh Patel' }), c.created_at);
    }
    if (['citizen_verification', 'resolved'].includes(c.status)) {
      insertEvent.run(uuid(), c.id, 'usr-worker-1', 'proof_uploaded', 'timeline.proof_uploaded', JSON.stringify({ distance_meters: 14.2 }), hoursAgoIso(1));
    }
    if (c.status === 'resolved') {
      insertEvent.run(uuid(), c.id, c.citizen_id, 'resolved', 'timeline.resolved', JSON.stringify({ rating: 5 }), hoursAgoIso(24));
    }
  }

  // Seed geotagged proof for cmp-3 (awaiting citizen verification!)
  db.prepare(`
    INSERT INTO proofs (id, complaint_id, worker_id, photo_data_url, lat, lng, distance_meters, captured_at, device_info, ai_advisory_verdict, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'prf-3', 'cmp-3', 'usr-worker-1', '/src/assets/images/civic_skyline_banner_1797506912612.jpg',
    22.72485, 75.88425, 11.4, hoursAgoIso(1), 'NagarSeva Field Camera v1 (GPS Verified)',
    'Advisory: Heavy-duty precast concrete manhole cover seated flush with road surface.', hoursAgoIso(1)
  );

  // 7. Tankers & Pending Orders ready for Smart Batching demonstration
  const tankers = [
    { id: 'tnk-1', registration_no: 'MP-09-NS-4101', driver_name: 'Mahesh Yadav', driver_phone: '+919826077001', capacity_litres: 10000, depot_lat: 22.7350, depot_lng: 75.8620, status: 'available' },
    { id: 'tnk-2', registration_no: 'MP-09-NS-4102', driver_name: 'Dinesh Verma', driver_phone: '+919826077002', capacity_litres: 10000, depot_lat: 22.7190, depot_lng: 75.8750, status: 'on_trip' },
    { id: 'tnk-3', registration_no: 'MP-09-NS-4103', driver_name: 'Kamlesh Chouhan', driver_phone: '+919826077003', capacity_litres: 5000, depot_lat: 22.7020, depot_lng: 75.8450, status: 'available' },
  ];
  const insertTanker = db.prepare('INSERT INTO tankers (id, registration_no, driver_name, driver_phone, capacity_litres, depot_lat, depot_lng, current_lat, current_lng, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  for (const t of tankers) {
    insertTanker.run(t.id, t.registration_no, t.driver_name, t.driver_phone, t.capacity_litres, t.depot_lat, t.depot_lng, t.depot_lat, t.depot_lng, t.status);
  }

  // Active batched trip + pending cluster orders within 500m in Bhagirathpura & Khajrana
  db.prepare('INSERT INTO tanker_trips (id, trip_code, tanker_id, total_litres, is_batched, stops_count, estimated_distance_km, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'trp-1', 'TRIP-IND-101', 'tnk-2', 8000, 1, 2, 4.6, 'dispatched', hoursAgoIso(1)
  );

  const insertOrder = db.prepare(`
    INSERT INTO tanker_orders (id, order_code, citizen_id, citizen_name, phone, ward_id, quantity_litres, purpose, urgency, preferred_slot, lat, lng, address, landmark, status, trip_id, stop_sequence, eta_minutes, delivery_otp, batched_neighbors_count, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  // Dispatched batched orders on trp-1
  insertOrder.run('ord-1', 'WT-IND-88101', 'usr-citizen-1', 'Aarav Sharma', '+919826011001', 'ward-4', 5000, 'drinking', 'urgent', 'Morning 07:00-09:00', 22.7435, 75.8572, '142 Sector B, Bhagirathpura', 'Near Sai Mandir', 'dispatched', 'trp-1', 1, 14, '4829', 1, hoursAgoIso(2), created);
  insertOrder.run('ord-2', 'WT-IND-88102', 'usr-citizen-2', 'Priya Deshmukh', '+919826011002', 'ward-4', 3000, 'domestic', 'normal', 'Morning 07:00-09:00', 22.7448, 75.8584, '188 Sector B, Bhagirathpura', 'Lane 4 Corner', 'dispatched', 'trp-1', 2, 22, '7194', 1, hoursAgoIso(2), created);

  // Pending orders within 350m of each other in Khajrana ready for Smart Batching click!
  insertOrder.run('ord-3', 'WT-IND-88103', 'usr-citizen-2', 'Priya Deshmukh', '+919826011002', 'ward-7', 3000, 'drinking', 'normal', 'Afternoon 12:00-14:00', 22.7285, 75.9098, '19 Khajrana Main Rd', 'Near Ganesh Temple', 'placed', null, null, null, '5512', 0, hoursAgoIso(0.5), created);
  insertOrder.run('ord-4', 'WT-IND-88104', 'usr-citizen-1', 'Sunita Malviya', '+919826011099', 'ward-7', 3000, 'domestic', 'normal', 'Afternoon 12:00-14:00', 22.7296, 75.9109, '44 Khajrana Sector 2', 'Behind Primary School', 'placed', null, null, null, '6208', 0, hoursAgoIso(0.4), created);
  insertOrder.run('ord-5', 'WT-IND-88105', 'usr-citizen-1', 'Karan Solanki', '+919826011088', 'ward-7', 2000, 'drinking', 'urgent', 'Afternoon 12:00-14:00', 22.7279, 75.9114, '71 Khajrana Sector 3', 'Opposite Dairy Booth', 'placed', null, null, null, '9031', 0, hoursAgoIso(0.2), created);

  // 8. Water Crisis Index (WCI) & Agri Layers
  const wciSeed = [
    { ward_id: 'ward-1', c: 28, t: 20, r: 22, rain: 30, gw: 25, d: 18, cmp: 14, tnk: 8, rd: 12.4, gw_m: 14.2, trend: 'down', issue: 'Minor pipe pressure drops' },
    { ward_id: 'ward-2', c: 42, t: 38, r: 30, rain: 34, gw: 48, d: 28, cmp: 24, tnk: 18, rd: 15.8, gw_m: 22.5, trend: 'stable', issue: 'Borewell depletion in summer' },
    { ward_id: 'ward-3', c: 34, t: 26, r: 28, rain: 30, gw: 32, d: 22, cmp: 18, tnk: 11, rd: 13.1, gw_m: 16.8, trend: 'down', issue: 'Old feeder valve leaks' },
    { ward_id: 'ward-4', c: 88, t: 92, r: 84, rain: 62, gw: 78, d: 74, cmp: 68, tnk: 94, rd: 28.5, gw_m: 38.4, trend: 'up', issue: 'High tanker demand & recurring bursts' },
    { ward_id: 'ward-5', c: 64, t: 68, r: 58, rain: 52, gw: 65, d: 46, cmp: 41, tnk: 52, rd: 22.0, gw_m: 29.1, trend: 'up', issue: 'Tail-end low supply pressure' },
    { ward_id: 'ward-6', c: 48, t: 40, r: 36, rain: 38, gw: 44, d: 35, cmp: 29, tnk: 24, rd: 17.2, gw_m: 21.0, trend: 'stable', issue: 'Hostel cluster peak demand' },
    { ward_id: 'ward-7', c: 91, t: 89, r: 86, rain: 65, gw: 82, d: 78, cmp: 74, tnk: 88, rd: 31.2, gw_m: 41.6, trend: 'up', issue: 'Contamination & intermittent supply' },
    { ward_id: 'ward-8', c: 69, t: 74, r: 60, rain: 58, gw: 76, d: 52, cmp: 38, tnk: 61, rd: 26.4, gw_m: 35.8, trend: 'up', issue: 'Peri-urban groundwater stress' },
  ];
  const insertWci = db.prepare(`
    INSERT INTO water_crisis_scores (id, ward_id, wci, level, complaints_30d, tanker_demand_30d, rainfall_deficit_pct, groundwater_depth_m, trend, top_issue, computed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertAgri = db.prepare(`
    INSERT INTO agri_layers (id, ward_id, soil_fertility_index, soil_status, moisture_pct, groundwater_stage, rainfall_anomaly_pct, data_source, measured_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const s of wciSeed) {
    const { wci, level } = computeWaterCrisisIndex({
      complaintsDensityScore: s.c,
      tankerDemandDensityScore: s.t,
      recurrenceScore: s.r,
      rainfallDeficitScore: s.rain,
      groundwaterDepletionScore: s.gw,
      avgResolutionDelayScore: s.d,
    });
    insertWci.run(uuid(), s.ward_id, wci, level, s.cmp, s.tnk, s.rd, s.gw_m, s.trend, s.issue, created);

    const fertility = Math.max(22, Math.round(92 - s.gw * 0.65));
    const soilStatus = fertility >= 65 ? 'Fertile (Black Cotton Alluvial)' : fertility >= 45 ? 'Moderate Stress (Low Nitrogen)' : 'Arid / Infertility Risk';
    const gwStage = s.gw >= 75 ? 'Over-Exploited (>100%)' : s.gw >= 50 ? 'Critical (85-100%)' : 'Safe (<70%)';
    insertAgri.run(
      uuid(), s.ward_id, fertility, soilStatus, Math.round(45 - s.rd * 0.7), gwStage, -s.rd,
      'ISRIC SoilGrids v2 + CGWB / India-WRIS District Baseline', '2026-12-01'
    );
  }

  // 9. Helplines (F9)
  const helplines = [
    { id: 'hlp-1', name: 'National Emergency (ERSS)', number: '112', category: 'emergency', city: 'National', verified_source: 'MHA ERSS India', last_verified_at: '2026-12-01' },
    { id: 'hlp-2', name: 'Police Control Room', number: '100', category: 'police', city: 'National', verified_source: 'State Police', last_verified_at: '2026-12-01' },
    { id: 'hlp-3', name: 'Fire & Rescue', number: '101', category: 'fire', city: 'National', verified_source: 'Municipal Fire Service', last_verified_at: '2026-12-01' },
    { id: 'hlp-4', name: 'Ambulance / Medical Emergency', number: '108', category: 'medical', city: 'National', verified_source: 'NHM 108 EMS', last_verified_at: '2026-12-01' },
    { id: 'hlp-5', name: 'Women Helpline', number: '181', category: 'women', city: 'National', verified_source: 'Ministry of WCD', last_verified_at: '2026-12-01' },
    { id: 'hlp-6', name: 'Childline India', number: '1098', category: 'child', city: 'National', verified_source: 'Childline 1098', last_verified_at: '2026-12-01' },
    { id: 'hlp-7', name: 'Cyber Crime Helpline', number: '1930', category: 'cyber', city: 'National', verified_source: 'I4C MHA Portal', last_verified_at: '2026-12-01' },
    { id: 'hlp-8', name: 'Elderline Senior Citizen', number: '14567', category: 'elder', city: 'National', verified_source: 'MoSJE Elderline', last_verified_at: '2026-12-01' },
    { id: 'hlp-9', name: 'Disaster Management (NDMA)', number: '1078', category: 'disaster', city: 'National', verified_source: 'NDMA / SDMA', last_verified_at: '2026-12-01' },
    { id: 'hlp-10', name: 'Municipal Water & Tanker Desk', number: '1916', category: 'water', city: 'Indore', verified_source: 'IMC Jal Board', last_verified_at: '2026-12-10' },
    { id: 'hlp-11', name: 'Electricity Fault (DISCOM)', number: '1912', category: 'electricity', city: 'Indore', verified_source: 'MPPKVVCL Urja Desk', last_verified_at: '2026-12-10' },
  ];
  const insertHelpline = db.prepare('INSERT INTO helplines (id, name, number, category, city, verified_source, last_verified_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (const h of helplines) insertHelpline.run(h.id, h.name, h.number, h.category, h.city, h.verified_source, h.last_verified_at);

  // 10. Schemes, News & RAG Knowledge Base (F4 & F16)
  const schemes = [
    {
      id: 'sch-1', title: 'AMRUT 2.0 — Functional Household Tap Connections', topic: 'water',
      summary: 'Provides 100% piped water supply coverage, rainwater harvesting recharge pits, and water-body rejuvenation in statutory towns.',
      eligibility: 'Urban households in notified municipal wards without metered tap connections.',
      how_to_apply: 'Apply via Municipal Ward Office or Citizen Portal under Water Connection Service with property ID.',
      official_url: 'https://amrut.mohua.gov.in/', source_name: 'Ministry of Housing & Urban Affairs', last_verified_at: '2026-12-05', is_pinned: 1,
    },
    {
      id: 'sch-2', title: 'Swachh Bharat Mission Urban 2.0 — Citizen Waste & C&D', topic: 'sanitation',
      summary: 'Door-to-door segregated waste collection, legacy dump remediation, and public toilet maintenance.',
      eligibility: 'All urban residents, RWAs, and commercial establishments.',
      how_to_apply: 'Request bin or bulk waste pickup through NagarSeva Sanitation category.',
      official_url: 'https://sbmurban.org/', source_name: 'MoHUA SBM-U 2.0', last_verified_at: '2026-12-05', is_pinned: 1,
    },
    {
      id: 'sch-3', title: 'Rooftop Rainwater Harvesting Property Tax Rebate (6%)', topic: 'tax',
      summary: 'Municipal corporation grants a 6% rebate on annual property tax for buildings with functional rainwater recharge pits.',
      eligibility: 'Plot size >= 140 sq.m with certified recharge filter installed.',
      how_to_apply: 'Upload geo-tagged pit inspection photo at Ward Revenue Desk before 31 March.',
      official_url: 'https://nagarseva.example.in/schemes/rwh-rebate', source_name: 'IMC Revenue Circular 2026-14', last_verified_at: '2026-12-10', is_pinned: 0,
    },
    {
      id: 'sch-4', title: 'PM Surya Ghar: Muft Bijli Yojana (Urban Rooftop Solar)', topic: 'energy',
      summary: 'Central subsidy up to Rs 78,000 for 3kW+ residential rooftop solar installations with net metering.',
      eligibility: 'Residential electricity consumers with valid DISCOM consumer number.',
      how_to_apply: 'Register on pmsuryaghar.gov.in and select empanelled vendor.',
      official_url: 'https://pmsuryaghar.gov.in/', source_name: 'MNRE Govt of India', last_verified_at: '2026-12-01', is_pinned: 0,
    },
  ];
  const insertScheme = db.prepare('INSERT INTO schemes (id, title, topic, summary, eligibility, how_to_apply, official_url, source_name, last_verified_at, is_pinned) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  for (const s of schemes) insertScheme.run(s.id, s.title, s.topic, s.summary, s.eligibility, s.how_to_apply, s.official_url, s.source_name, s.last_verified_at, s.is_pinned);

  const news = [
    { id: 'nws-1', title: 'Smart Tanker Batching Saves 42,000 Litres & 19 Trips in North Zone', topic: 'water', summary: 'Shared multi-stop tanker routing cut wait times in Bhagirathpura and Khajrana by 38% this week.', source_name: 'Municipal Jal Board Bulletin', published_at: hoursAgoIso(4), is_pinned: 1 },
    { id: 'nws-2', title: 'FY 2026-27 Municipal Budget: 34% Allocated to Water & Drainage Resilience', topic: 'budget', summary: 'Rs 1,420 Cr earmarked for SCADA leak detection, 18 overhead tanks, and stormwater rejuvenation.', source_name: 'IMC Finance Wing', published_at: hoursAgoIso(18), is_pinned: 1 },
    { id: 'nws-3', title: 'Property Tax Early-Bird Rebate Window Closes 31 December', topic: 'tax', summary: 'Pay online or at Ward Facilitation Centers to avail 5% prompt payment discount.', source_name: 'IMC Tax Department', published_at: hoursAgoIso(30), is_pinned: 0 },
  ];
  const insertNews = db.prepare('INSERT INTO news_items (id, title, topic, summary, source_name, published_at, is_pinned) VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (const n of news) insertNews.run(n.id, n.title, n.topic, n.summary, n.source_name, n.published_at, n.is_pinned);

  const kbDocs = [
    {
      id: 'kb-1', title: 'Municipal SLA & Proof-Based Closure Charter', source_name: 'Nagar Nigam Citizen Charter 2026',
      content: 'Water leaks and open manholes carry a 12-hour SLA. Sanitation has 24h SLA. Roads & streetlights carry 48h SLA. Workers cannot close a ticket without an in-app camera after-photo captured within 75 meters of the complaint location and verified by the citizen (or 72h auto-expiry audit). If a citizen rejects closure, the ticket reopens with half SLA and escalates to a senior officer.',
      last_verified_at: '2026-12-08',
    },
    {
      id: 'kb-2', title: 'Water Tanker Pricing & Emergency Dispatch Rules', source_name: 'Municipal Water Supply Rules',
      content: 'Municipal drinking water tankers (1000L, 5000L, 10000L) are free in declared crisis wards (WCI >= 60) and subsidised elsewhere. Orders within 500m and 2h are smart-batched onto a single TankerTrip to save fuel and water. Emergency orders bypass batching delay and dispatch immediately. Delivery requires citizen 4-digit OTP confirmation.',
      last_verified_at: '2026-12-09',
    },
    {
      id: 'kb-3', title: 'AMRUT 2.0 & Rainwater Harvesting Tax Rebate Rules', source_name: 'MoHUA & IMC Revenue Guidelines',
      content: 'Under AMRUT 2.0, households without piped supply can apply for Functional Household Tap Connections. Properties over 140 sq.m with verified rainwater harvesting recharge pits receive a 6% annual property tax rebate.',
      last_verified_at: '2026-12-05',
    },
  ];
  const insertKb = db.prepare('INSERT INTO kb_documents (id, title, source_name, content, last_verified_at) VALUES (?, ?, ?, ?, ?)');
  for (const k of kbDocs) insertKb.run(k.id, k.title, k.source_name, k.content, k.last_verified_at);

  // 11. Notifications & Audit log
  db.prepare('INSERT INTO notifications (id, user_id, title_key, body_key, params_json, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    uuid(), 'usr-citizen-1', 'notif.verify_ready_title', 'notif.verify_ready_body', JSON.stringify({ ticket_id: 'NS-IND-2612-C19D44' }), hoursAgoIso(1)
  );
  db.prepare('INSERT INTO audit_logs (id, actor_id, action, entity_type, entity_id, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    uuid(), 'usr-admin-1', 'kyc_approved', 'user', 'usr-citizen-1', JSON.stringify({ provider: 'digilocker_mock', masked_id: 'XXXX-XXXX-4821' }), created
  );
}
