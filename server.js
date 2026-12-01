'use strict';

require('dotenv').config();

const path = require('path');
const http = require('http');
const express = require('express');
const fs = require('fs');
// libsql is a drop-in replacement for better-sqlite3 that can sync with Turso.
// Locally (no TURSO_URL set) it behaves exactly like better-sqlite3 with carfox.db.
// In production (TURSO_URL set) it keeps a local replica synced with Turso cloud,
// so data survives redeploys.
const Database = require('libsql');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cors = require('cors');
const multer = require('multer');
const sharp = require('sharp');
const { WebSocketServer } = require('ws');
const { PutObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const { r2, bucket: r2Bucket, publicUrl: r2PublicUrl } = require('./lib/r2');
const { Resend } = require('resend');
const crypto = require('crypto');
const resend = new Resend(process.env.RESEND_API_KEY);

const photoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: function (req, file, cb) {
    const allowed = ['image/jpeg', 'image/png', 'image/webp'];
    if (allowed.includes(file.mimetype)) {
      return cb(null, true);
    }
    return cb(new Error('Only JPEG, PNG, and WebP images are allowed'));
  },
});

const PORT = Number(process.env.PORT) || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'carfox-dev-secret-change-me';
const TURSO_URL = process.env.TURSO_URL || '';
const TURSO_AUTH_TOKEN = process.env.TURSO_AUTH_TOKEN || '';
// When syncing with Turso we use a separate replica file so local dev
// (carfox.db) is never touched by production data.
const dbPath = TURSO_URL
  ? path.join(__dirname, 'turso-replica.db')
  : path.join(__dirname, 'carfox.db');

const app = express();
// Render sits behind a proxy: trust X-Forwarded-For so req.ip is the real client (used by the
// engagement abuse guard). Without this every visitor would share the proxy's IP.
app.set('trust proxy', true);
app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '100kb' }));

// ---- Admin panel location ----
// Set ADMIN_PATH (8–64 letters, digits, - or _, e.g. panel-k9x24f) to serve the admin pages and login only under
// /<ADMIN_PATH>/; /admin and /admin/* then answer like any unknown URL (plain 404). Unset (local dev): /admin.
// The /api/admin/* endpoints keep their names; they need an admin token and never reveal the page path.
const ADMIN_PATH_RAW = String(process.env.ADMIN_PATH || '').trim().replace(/^\/+|\/+$/g, '');
const ADMIN_PATH_VALID = /^[A-Za-z0-9_-]{8,64}$/.test(ADMIN_PATH_RAW) && ADMIN_PATH_RAW.toLowerCase() !== 'admin';
if (ADMIN_PATH_RAW && !ADMIN_PATH_VALID) {
  console.error('ADMIN_PATH is set but invalid (use 8-64 letters, digits, - or _); the admin panel stays at /admin.');
}
const ADMIN_PREFIX = '/' + (ADMIN_PATH_VALID ? ADMIN_PATH_RAW : 'admin');
console.log(ADMIN_PATH_VALID ? 'Admin panel: private path (ADMIN_PATH)' : 'Admin panel: /admin (ADMIN_PATH not set)');
function plainNotFound(res) {
  return res.status(404).type('text/plain').send('Not found');
}
// Admin pages: asset URLs versioned like every page, and their own /admin links pointed at the private prefix
// (/api/admin/* calls are left alone).
const adminHtmlCache = new Map();
function adminPageHtml(file, stat) {
  let hit = adminHtmlCache.get(file);
  if (!hit || hit.mtime !== stat.mtimeMs) {
    const html = versionAssetRefs(fs.readFileSync(file, 'utf8')).replace(/(?<!\/api)\/admin(?=[\/'"?#])/g, ADMIN_PREFIX);
    hit = { mtime: stat.mtimeMs, html: html };
    adminHtmlCache.set(file, hit);
  }
  return hit.html;
}
app.use(function adminGate(req, res, next) {
  let p = req.path;
  try { p = decodeURIComponent(p); } catch (_) { return plainNotFound(res); }
  const lower = p.toLowerCase();
  if (ADMIN_PATH_VALID && (lower === '/admin' || lower.indexOf('/admin/') === 0)) return plainNotFound(res);
  if (p !== ADMIN_PREFIX && p.indexOf(ADMIN_PREFIX + '/') !== 0) return next();
  if (req.method !== 'GET' && req.method !== 'HEAD') return plainNotFound(res);
  const rest = p.slice(ADMIN_PREFIX.length).replace(/^\/+/, '');
  if (!rest) return res.redirect(302, ADMIN_PREFIX + '/index.html');
  if (rest === 'applications.html') return res.redirect(302, ADMIN_PREFIX + '/dealers.html'); // retired page
  if (!/^[a-z0-9-]+\.html$/.test(rest)) return plainNotFound(res);
  const file = path.join(__dirname, 'admin', rest);
  let stat;
  try { stat = fs.statSync(file); } catch (_) { return plainNotFound(res); }
  if (!stat.isFile()) return plainNotFound(res);
  res.set({
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex, nofollow, noarchive',
    // Never send the private path to other sites in a Referer header.
    'Referrer-Policy': 'same-origin'
  });
  return res.send(adminPageHtml(file, stat));
});

function createRawDb() {
  return TURSO_URL
    ? new Database(dbPath, { syncUrl: TURSO_URL, authToken: TURSO_AUTH_TOKEN })
    : new Database(dbPath);
}

let rawDb = createRawDb();

// Turso's remote write stream can expire after idle periods ("stream not found").
// When that happens we recreate the connection and retry the operation once.
function isStreamError(err) {
  const msg = String((err && err.message) || '');
  return /stream not found|stream expired|status=404/i.test(msg);
}

function reconnectDb() {
  console.warn('Turso: connection stale, reconnecting...');
  try { rawDb.close(); } catch (_) {}
  rawDb = createRawDb();
  try {
    rawDb.sync();
    console.log('Turso: reconnected and synced');
  } catch (err) {
    console.error('Turso: sync after reconnect failed:', err);
  }
}

function withReconnect(fn) {
  try {
    return fn();
  } catch (err) {
    if (TURSO_URL && isStreamError(err)) {
      reconnectDb();
      return fn();
    }
    throw err;
  }
}

// db facade with the same API the rest of the code expects (prepare/exec/pragma).
// Statements are prepared lazily on each call so a reconnect is always picked up.
const db = {
  prepare: function (sql) {
    function call(method, args) {
      return withReconnect(function () {
        const stmt = rawDb.prepare(sql);
        return stmt[method].apply(stmt, args);
      });
    }
    return {
      run: function () { return call('run', Array.prototype.slice.call(arguments)); },
      get: function () { return call('get', Array.prototype.slice.call(arguments)); },
      all: function () { return call('all', Array.prototype.slice.call(arguments)); },
    };
  },
  exec: function (sql) {
    return withReconnect(function () { return rawDb.exec(sql); });
  },
  pragma: function (p, opts) {
    return withReconnect(function () { return rawDb.pragma(p, opts); });
  },
  sync: function () {
    return rawDb.sync();
  },
};

if (TURSO_URL) {
  try {
    db.sync();
    console.log('Turso: initial sync complete');
  } catch (err) {
    console.error('Turso: initial sync failed:', err);
  }
  // Re-sync every 60 seconds so the local replica stays fresh and the
  // connection is kept warm (helps prevent stream expiry).
  setInterval(function () {
    try {
      db.sync();
    } catch (err) {
      if (isStreamError(err)) {
        reconnectDb();
      } else {
        console.error('Turso: periodic sync failed:', err);
      }
    }
  }, 60 * 1000);
}
const requireAdmin = require('./middleware/requireAdmin')(db, JWT_SECRET);
const requireDealer = require('./middleware/requireDealer')(db, JWT_SECRET);
const requireBuyer = require('./middleware/requireBuyer')(db, JWT_SECRET);
const requireMessagingAuth = require('./middleware/requireMessagingAuth')(db, JWT_SECRET);
const createConversationsLib = require('./lib/conversations');
const conversationsLib = createConversationsLib(db);
try {
  db.pragma('journal_mode = WAL');
} catch (err) {
  // Turso replicas manage their own journal mode; safe to ignore
  console.warn('WAL pragma skipped:', err.message);
}
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    full_name TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
`);

// Initialize database schema from file and enforce foreign keys
try {
  db.pragma('foreign_keys = ON');
  const schemaPath = path.join(__dirname, 'db', 'schema.sql');
  if (fs.existsSync(schemaPath)) {
    const schemaSql = fs.readFileSync(schemaPath, 'utf8');
    if (schemaSql && schemaSql.trim().length > 0) {
      db.exec(schemaSql);
    }
  }
  console.log('Database initialized');
} catch (err) {
  console.error('Database initialization failed:', err);
}

function hasDbColumn(table, column) {
  const rows = db.prepare('PRAGMA table_info(' + table + ');').all();
  // SQLite column names are case-insensitive and Turso can report them in a different
  // case than they were declared, so compare case-insensitively. Otherwise a column that
  // already exists is "missing", ALTER TABLE fails with "duplicate column", and boot crashes.
  const wanted = String(column).toLowerCase();
  return rows.some(function (r) {
    return String(r.name).toLowerCase() === wanted;
  });
}
if (!hasDbColumn('vehicles', 'published_at')) {
  db.exec('ALTER TABLE vehicles ADD COLUMN published_at DATETIME;');
}
if (!hasDbColumn('vehicles', 'views')) {
  db.exec('ALTER TABLE vehicles ADD COLUMN views INTEGER NOT NULL DEFAULT 0;');
}
if (!hasDbColumn('vehicles', 'updated_at')) {
  db.exec('ALTER TABLE vehicles ADD COLUMN updated_at TEXT;');
  db.exec('UPDATE vehicles SET updated_at = created_at WHERE updated_at IS NULL;');
}
if (!hasDbColumn('users', 'avatar_url')) {
  db.exec('ALTER TABLE users ADD COLUMN avatar_url TEXT;');
}
if (!hasDbColumn('dealerships', 'governorate')) {
  db.exec('ALTER TABLE dealerships ADD COLUMN governorate TEXT;');
  db.exec("UPDATE dealerships SET governorate = city WHERE governorate IS NULL OR governorate = '';");
}
if (!hasDbColumn('dealerships', 'whatsapp')) {
  db.exec('ALTER TABLE dealerships ADD COLUMN whatsapp TEXT;');
}
function addColumnIfMissing(table, column, definition) {
  if (hasDbColumn(table, column)) return;
  try {
    db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + column + ' ' + definition + ';');
  } catch (err) {
    if (/duplicate column/i.test(String(err && err.message))) {
      console.warn('Column ' + table + '.' + column + ' already exists; skipping migration');
      return;
    }
    throw err;
  }
}

// Dealer membership (phase 1, no payments): plan name + how many listings it allows.
// Note: Turso stores this column as "PLAN" (it treats plan as a keyword), so every SELECT
// below aliases it ("plan AS plan") to get a lowercase key back.
addColumnIfMissing('dealerships', 'plan', "TEXT NOT NULL DEFAULT 'basic'");
addColumnIfMissing('dealerships', 'listing_limit', 'INTEGER NOT NULL DEFAULT 50');

// Account suspension (admin-controlled). A suspended dealer can still log in and read, but
// their listings are hidden everywhere and they cannot list or message. A suspended buyer
// can browse but cannot message or send inquiries. Unsuspending flips the flag back; nothing
// else is modified, so everything reappears exactly as it was.
addColumnIfMissing('dealerships', 'suspended', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('dealerships', 'suspension_reason', 'TEXT');
addColumnIfMissing('dealerships', 'suspended_at', 'TEXT');
// Dealer profile extras: logo (R2), website, and a map pin.
addColumnIfMissing('dealerships', 'logo_url', 'TEXT');
addColumnIfMissing('dealerships', 'website', 'TEXT');
addColumnIfMissing('dealerships', 'lat', 'REAL');
addColumnIfMissing('dealerships', 'lng', 'REAL');

function suspendedError(reason) {
  const r = reason ? String(reason).trim() : '';
  return {
    error: 'Your account has been suspended' + (r ? ': ' + r : '') + '. Contact support.',
    code: 'SUSPENDED',
    reason: r || null
  };
}
// After requireDealer: block listing writes for a suspended dealership.
function dealerSuspendedGuard(req, res, next) {
  if (req.dealership && req.dealership.suspended) {
    return res.status(403).json(suspendedError(req.dealership.suspension_reason));
  }
  return next();
}
// After requireBuyer: block inquiries for a suspended buyer.
function buyerSuspendedGuard(req, res, next) {
  if (req.user && req.user.suspended) {
    return res.status(403).json(suspendedError(req.user.suspension_reason));
  }
  return next();
}
// After requireMessagingAuth: block new messages from either side while suspended.
function messagingSuspendedGuard(req, res, next) {
  if (req.messagingRole === 'buyer' && req.user && req.user.suspended) {
    return res.status(403).json(suspendedError(req.user.suspension_reason));
  }
  if (req.messagingRole === 'dealer' && req.dealership && req.dealership.suspended) {
    return res.status(403).json(suspendedError(req.dealership.suspension_reason));
  }
  return next();
}

const DEALER_PLANS = {
  basic: { label: 'Basic', listing_limit: 50 },
  pro: { label: 'Pro', listing_limit: 100 },
  custom: { label: 'Custom', listing_limit: null }
};
const LISTING_LIMIT_MESSAGE = "You've reached your plan's listing limit. Upgrade to add more.";

function getDealerPlan(dealershipId) {
  const row = db.prepare('SELECT plan AS plan, listing_limit FROM dealerships WHERE id = ?').get(dealershipId);
  const plan = row && row.plan ? String(row.plan) : 'basic';
  const limit = row && row.listing_limit != null ? Number(row.listing_limit) : DEALER_PLANS.basic.listing_limit;
  return { plan: plan, listing_limit: limit };
}

// Listings that count against the plan: everything published (active, paused, sold).
// Drafts and archived vehicles are free, so a dealer can always prepare a listing.
function countPlanListings(dealershipId, excludeVehicleId) {
  const row = db
    .prepare(
      "SELECT COUNT(*) AS c FROM vehicles WHERE dealership_id = ? AND status IN ('active', 'paused', 'sold') AND id != ?"
    )
    .get(dealershipId, excludeVehicleId || 0);
  return row.c;
}

function listingLimitError(dealershipId, excludeVehicleId) {
  const plan = getDealerPlan(dealershipId);
  const used = countPlanListings(dealershipId, excludeVehicleId);
  if (used >= plan.listing_limit) {
    return {
      error: LISTING_LIMIT_MESSAGE,
      code: 'LISTING_LIMIT',
      plan: plan.plan,
      listing_limit: plan.listing_limit,
      listings_used: used
    };
  }
  return null;
}

db.exec(`
  CREATE TABLE IF NOT EXISTS email_verification_tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    token TEXT NOT NULL UNIQUE,
    expires_at TEXT NOT NULL,
    used INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS password_reset_tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    token TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )
`);

// Buyer engagement clicks (WhatsApp / call / message / share / website), separate from views.
db.exec(`
  CREATE TABLE IF NOT EXISTS engagement_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    vehicle_id INTEGER,
    dealership_id INTEGER NOT NULL,
    event_type TEXT NOT NULL CHECK (event_type IN ('whatsapp', 'call', 'message', 'share', 'website')),
    created_at TEXT NOT NULL
  )
`);
db.exec('CREATE INDEX IF NOT EXISTS idx_engagement_dealership_created ON engagement_events(dealership_id, created_at)');
db.exec('CREATE INDEX IF NOT EXISTS idx_engagement_vehicle ON engagement_events(vehicle_id)');

// Buyer reports about a listing ("Report this listing" on the detail page -> /report-listing.html). Admins work
// them on /admin/reports.html (status open | resolved | dismissed). reporter_* are cleared if the buyer deletes
// their account; rows go with the listing on hard delete.
db.exec(`
  CREATE TABLE IF NOT EXISTS listing_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    vehicle_id INTEGER NOT NULL,
    reason TEXT NOT NULL,
    details TEXT,
    reporter_email TEXT,
    reporter_user_id INTEGER,
    reporter_ip TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    admin_note TEXT,
    created_at TEXT NOT NULL,
    resolved_at TEXT,
    resolved_by INTEGER
  )
`);
db.exec('CREATE INDEX IF NOT EXISTS idx_listing_reports_status ON listing_reports(status, created_at)');
db.exec('CREATE INDEX IF NOT EXISTS idx_listing_reports_vehicle ON listing_reports(vehicle_id)');

// Vehicle history reports are not built yet; report.html collects "notify me" emails (optionally for a make /
// model). One row per email + make + model. Removed if the buyer deletes their account.
db.exec(`
  CREATE TABLE IF NOT EXISTS history_waitlist (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL,
    brand TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    user_id INTEGER,
    ip TEXT,
    created_at TEXT NOT NULL
  )
`);
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_history_waitlist_unique ON history_waitlist(email, brand, model)');

// Promoted listings (admin-controlled, no payments yet). A listing is featured while promoted = 1 and
// promoted_from <= now < promoted_until. Dates are ISO UTC strings (toISOString format), so SQL compares them
// as text against strftime(...'now') in the same format; expiry is therefore exact even between sweeps.
// promoted_by = admin user id, promoted_at = when it was set. The sweep clears the flag after expiry and keeps
// the dates as history. engagement_events.promoted = 1 when the click came from a promoted placement.
addColumnIfMissing('vehicles', 'promoted', 'INTEGER NOT NULL DEFAULT 0');
// Vehicle condition: 'new' | 'used'. Column is car_condition (not "condition", to stay clear of SQL keyword
// handling on Turso); the API calls it "condition". The default backfills every existing listing to 'used'.
addColumnIfMissing('vehicles', 'car_condition', "TEXT NOT NULL DEFAULT 'used'");
// Optional specs shown in the detail page's Vehicle Highlights: drive_type 'FWD' | 'RWD' | '4WD' | 'AWD', and a
// free-text engine description (column engine_spec, API "engine" — kept off keyword-like names, as with
// car_condition). Both belong to the physical-inspection trust factor.
addColumnIfMissing('vehicles', 'drive_type', 'TEXT');
addColumnIfMissing('vehicles', 'engine_spec', 'TEXT');
// When the dealership acquired the car (YYYY-MM-DD). Dealer-only: inventory, insights (days in stock), CSV export.
// Public endpoints select explicit columns and never return it.
addColumnIfMissing('vehicles', 'purchase_date', 'TEXT');
addColumnIfMissing('vehicles', 'promoted_from', 'TEXT');
addColumnIfMissing('vehicles', 'promoted_until', 'TEXT');
addColumnIfMissing('vehicles', 'promoted_by', 'INTEGER');
addColumnIfMissing('vehicles', 'promoted_at', 'TEXT');
addColumnIfMissing('engagement_events', 'promoted', 'INTEGER NOT NULL DEFAULT 0');

// ---- Event logs for future reports (anonymous; no IP or user is stored) ----
// view_events: one row per listing view (POST /api/cars/:id/view). vehicles.views stays the all-time counter the
//   existing UI reads; these rows add timestamps. promoted = the view came from a promoted placement while the
//   listing was really promoted (same rule as engagement_events).
// search_events: one row per executed search on the results page (GET /api/cars), de-duplicated per client so
//   paging / sorting / reloads of the same filters count once and a quick burst of filter clicks counts as its
//   final state. Both keep 12 months (pruneEventLogs).
db.exec(`
  CREATE TABLE IF NOT EXISTS view_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    vehicle_id INTEGER NOT NULL,
    dealership_id INTEGER NOT NULL,
    promoted INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )
`);
db.exec('CREATE INDEX IF NOT EXISTS idx_view_events_created ON view_events(created_at)');
db.exec('CREATE INDEX IF NOT EXISTS idx_view_events_vehicle ON view_events(vehicle_id, created_at)');
db.exec('CREATE INDEX IF NOT EXISTS idx_view_events_dealership ON view_events(dealership_id, created_at)');
db.exec(`
  CREATE TABLE IF NOT EXISTS search_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    query_text TEXT,
    city TEXT,
    make TEXT,
    model TEXT,
    year_min INTEGER,
    year_max INTEGER,
    price_min INTEGER,
    price_max INTEGER,
    mileage_min INTEGER,
    mileage_max INTEGER,
    body_type TEXT,
    transmission TEXT,
    fuel_type TEXT,
    car_condition TEXT,
    color TEXT,
    features_count INTEGER NOT NULL DEFAULT 0,
    verified_only INTEGER NOT NULL DEFAULT 0,
    results_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )
`);
db.exec('CREATE INDEX IF NOT EXISTS idx_search_events_created ON search_events(created_at)');

// Per-IP sliding-window cap (same pattern as engagementAllowed); the IP lives only in memory.
function makeIpLimiter(maxPerWindow, windowMs) {
  const hits = new Map();
  setInterval(function () {
    const now = Date.now();
    hits.forEach(function (arr, ip) { if (!arr.length || now - arr[arr.length - 1] > windowMs) hits.delete(ip); });
  }, 5 * 60 * 1000).unref();
  return function allowed(ip) {
    const now = Date.now();
    const recent = (hits.get(ip) || []).filter(function (t) { return now - t < windowMs; });
    if (recent.length >= maxPerWindow) { hits.set(ip, recent); return false; }
    recent.push(now);
    hits.set(ip, recent);
    return true;
  };
}
const viewLogAllowed = makeIpLimiter(30, 60 * 1000);   // logged view rows per IP per minute (the counter is unaffected)
const searchLogAllowed = makeIpLimiter(60, 60 * 1000); // new search rows per IP per minute (all browsers behind that IP)

const SEARCH_REPEAT_MS = 30 * 60 * 1000; // same filters again from the same client: not a new search
const SEARCH_BURST_MS = 3 * 1000;        // filter changes this close together: one search, keep the final state
// Keyed by IP + user agent (memory only) so people sharing a carrier-NAT IP are not merged into one client.
const lastSearchByIp = new Map();        // ip|ua -> { key, at, rowId }
setInterval(function () {
  const now = Date.now();
  lastSearchByIp.forEach(function (v, ip) { if (now - v.at > SEARCH_REPEAT_MS) lastSearchByIp.delete(ip); });
}, 10 * 60 * 1000).unref();

function searchEventRecord(query, total) {
  const text = function (v, max) { const t = String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max || 120); return t || null; };
  const list = function (v) {
    const items = parseCsvQueryParam(v).map(function (x) { return String(x).trim(); }).filter(Boolean);
    return items.length ? items.sort(function (a, b) { return a.localeCompare(b); }).join(',').slice(0, 300) : null;
  };
  const int = function (v) { const n = parseOptionalNumber(v); return n == null || !isFinite(n) ? null : Math.round(n); };
  const makes = list(query.make);
  return {
    query_text: text(query.q, 120) ? text(query.q, 120).toLowerCase() : null,
    city: list(query.city),
    make: makes,
    model: makes && makes.indexOf(',') === -1 ? text(query.model, 80) : null,
    year_min: int(query.min_year),
    year_max: int(query.max_year),
    price_min: int(query.min_price),
    price_max: int(query.max_price),
    mileage_min: int(query.min_mileage),
    mileage_max: int(query.max_mileage),
    body_type: list(query.body_type),
    transmission: text(query.transmission, 40),
    fuel_type: list(query.fuel_type),
    car_condition: list(query.condition),
    color: list(query.color),
    features_count: parseFeatureIdList(query.features).length,
    verified_only: (parseOptionalNumber(query.min_trust) || 0) > 0 ? 1 : 0,
    results_count: Number(total) || 0
  };
}
const SEARCH_EVENT_COLUMNS = ['query_text', 'city', 'make', 'model', 'year_min', 'year_max', 'price_min', 'price_max',
  'mileage_min', 'mileage_max', 'body_type', 'transmission', 'fuel_type', 'car_condition', 'color',
  'features_count', 'verified_only', 'results_count'];

// Never throws: logging must not break the results page.
function logSearchEvent(req, total) {
  try {
    const rec = searchEventRecord(req.query, total);
    const keyObj = Object.assign({}, rec);
    delete keyObj.results_count;
    const key = JSON.stringify(keyObj);
    const ip = req.ip || 'unknown';
    const client = ip + '|' + String(req.get('user-agent') || '').slice(0, 200);
    const now = Date.now();
    const last = lastSearchByIp.get(client);
    if (last && last.key === key && now - last.at < SEARCH_REPEAT_MS) { last.at = now; return; }
    const values = SEARCH_EVENT_COLUMNS.map(function (c) { return rec[c]; });
    if (last && last.rowId && now - last.at < SEARCH_BURST_MS) {
      const upd = db.prepare('UPDATE search_events SET ' + SEARCH_EVENT_COLUMNS.map(function (c) { return c + ' = ?'; }).join(', ') + ' WHERE id = ?');
      upd.run(...values, last.rowId);
      last.key = key;
      last.at = now;
      return;
    }
    if (!searchLogAllowed(ip)) return;
    const ins = db.prepare('INSERT INTO search_events (' + SEARCH_EVENT_COLUMNS.join(', ') + ', created_at) VALUES (' +
      SEARCH_EVENT_COLUMNS.map(function () { return '?'; }).join(', ') + ', ?)');
    const info = ins.run(...values, new Date(now).toISOString());
    lastSearchByIp.set(client, { key: key, at: now, rowId: Number(info.lastInsertRowid) });
  } catch (err) {
    console.error('search event log failed:', err && err.message);
  }
}

// Keep 12 months of event rows. Runs a minute after boot, then daily.
const EVENT_LOG_RETENTION_MS = 365 * 24 * 60 * 60 * 1000;
function pruneEventLogs() {
  try {
    const cutoff = new Date(Date.now() - EVENT_LOG_RETENTION_MS).toISOString();
    const v = db.prepare('DELETE FROM view_events WHERE created_at < ?').run(cutoff).changes;
    const se = db.prepare('DELETE FROM search_events WHERE created_at < ?').run(cutoff).changes;
    if (v || se) console.log('Event log retention: removed ' + v + ' view and ' + se + ' search rows older than 12 months');
  } catch (err) {
    console.error('Event log retention failed:', err && err.message);
  }
}
setTimeout(pruneEventLogs, 60 * 1000).unref();
setInterval(pruneEventLogs, 24 * 60 * 60 * 1000).unref();

const PROMO_NOW_SQL = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
// Live right now (for "v" = vehicles).
const PROMO_ACTIVE_SQL = '(COALESCE(v.promoted, 0) = 1 AND v.promoted_from <= ' + PROMO_NOW_SQL + ' AND v.promoted_until > ' + PROMO_NOW_SQL + ')';
// Live or scheduled to start later (admin "Promoted" tab).
const PROMO_CURRENT_SQL = '(COALESCE(v.promoted, 0) = 1 AND v.promoted_until > ' + PROMO_NOW_SQL + ')';

function expirePromotions() {
  try {
    const r = db.prepare('UPDATE vehicles SET promoted = 0 WHERE COALESCE(promoted, 0) = 1 AND promoted_until <= ?').run(new Date().toISOString());
    if (r && r.changes) console.log('Promotions expired:', r.changes);
  } catch (e) {
    console.error('expirePromotions failed:', e);
  }
}
expirePromotions();
setInterval(expirePromotions, 10 * 60 * 1000).unref();

// Card columns for promoted rows (home Featured section and the browse page's pinned results).
function promoCardColumns() {
  return `
    v.id, v.year, v.make, v.model, v.trim, v.mileage, v.price,
    v.body_type, v.transmission, v.fuel_type, v.car_condition, v.exterior_color, v.published_at,
    p.url AS primary_photo_url, COALESCE(v.trust_score, 0) AS trust_score, v.value_rating, v.value_pct, v.value_median, v.value_comparables,
    (SELECT COUNT(*) FROM vehicle_photos ph WHERE ph.vehicle_id = v.id) AS photo_count,
    (SELECT GROUP_CONCAT(url, char(31)) FROM (SELECT ph.url FROM vehicle_photos ph WHERE ph.vehicle_id = v.id ORDER BY ph.is_primary DESC, ph.display_order ASC, ph.id ASC LIMIT 5)) AS photo_urls,
    (SELECT COUNT(*) FROM vehicle_features vf WHERE vf.vehicle_id = v.id) AS feature_count,
    (SELECT GROUP_CONCAT(name, char(31)) FROM (SELECT f.name FROM vehicle_features vf JOIN features f ON f.id = vf.feature_id WHERE vf.vehicle_id = v.id ORDER BY${FEATURE_ORDER_SQL} LIMIT 3)) AS feature_preview,
    d.id AS dealer_id, d.business_name AS dealer_business_name, d.city AS dealer_city, d.state AS dealer_state,
    d.governorate AS dealer_governorate, d.phone AS dealer_phone, d.whatsapp AS dealer_whatsapp, d.logo_url AS dealer_logo_url,
    1 AS is_promoted`;
}

// Admin email invitations (buyer / dealer). status: sending | sent | failed | registered
db.exec(`
  CREATE TABLE IF NOT EXISTS invitations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('buyer', 'dealer')),
    invited_by INTEGER,
    invited_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'sent',
    error TEXT,
    registered_at TEXT
  )
`);
db.exec('CREATE INDEX IF NOT EXISTS idx_invitations_email ON invitations(email)');
db.exec('CREATE INDEX IF NOT EXISTS idx_invitations_invited_at ON invitations(invited_at)');

const ENGAGEMENT_TYPES = { whatsapp: true, call: true, message: true, share: true, website: true };
const ENGAGEMENT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

// Abuse guard: at most 10 events per minute per IP; extra ones are silently ignored.
const engagementHits = new Map();
function engagementAllowed(ip) {
  const now = Date.now();
  const recent = (engagementHits.get(ip) || []).filter(function (t) { return now - t < 60 * 1000; });
  if (recent.length >= 10) {
    engagementHits.set(ip, recent);
    return false;
  }
  recent.push(now);
  engagementHits.set(ip, recent);
  return true;
}
setInterval(function () {
  const now = Date.now();
  engagementHits.forEach(function (arr, ip) {
    if (!arr.length || now - arr[arr.length - 1] > 60 * 1000) engagementHits.delete(ip);
  });
}, 5 * 60 * 1000).unref();

function engagementSummary(dealershipId) {
  const since = new Date(Date.now() - ENGAGEMENT_WINDOW_MS).toISOString();
  const rows = db
    .prepare('SELECT event_type, COUNT(*) AS c FROM engagement_events WHERE dealership_id = ? AND created_at >= ? GROUP BY event_type')
    .all(dealershipId, since);
  const breakdown = { whatsapp: 0, call: 0, message: 0, share: 0, website: 0 };
  let total = 0;
  rows.forEach(function (r) {
    if (breakdown[r.event_type] != null) breakdown[r.event_type] = r.c;
    total += r.c;
  });
  return { total: total, breakdown: breakdown };
}

function touchVehicleUpdatedAt(vehicleId) {
  db.prepare('UPDATE vehicles SET updated_at = ? WHERE id = ?').run(new Date().toISOString(), vehicleId);
}

function vehiclesStatusAllowsArchived() {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'vehicles'").get();
  return row && row.sql && row.sql.indexOf("'archived'") !== -1;
}

function ensureVehiclesArchivedStatus() {
  if (vehiclesStatusAllowsArchived()) return;
  const cols = db.prepare('PRAGMA table_info(vehicles)').all();
  const colNames = cols.map(function (c) {
    return c.name;
  });
  const insertCols = colNames.join(', ');
  db.pragma('foreign_keys = OFF');
  db.exec('DROP TABLE IF EXISTS vehicles_new');
  db.exec(`
    CREATE TABLE IF NOT EXISTS vehicles_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dealership_id INTEGER NOT NULL,
      vin TEXT NOT NULL,
      year INTEGER NOT NULL,
      make TEXT NOT NULL,
      model TEXT NOT NULL,
      trim TEXT,
      mileage INTEGER NOT NULL,
      price REAL NOT NULL,
      body_type TEXT,
      transmission TEXT,
      fuel_type TEXT,
      exterior_color TEXT,
      interior_color TEXT,
      description TEXT,
      status TEXT NOT NULL CHECK (status IN ('draft', 'active', 'sold', 'paused', 'archived')),
      views INTEGER NOT NULL DEFAULT 0,
      published_at DATETIME,
      updated_at TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (dealership_id) REFERENCES dealerships(id) ON DELETE CASCADE
    );
  `);
  db.exec(
    'INSERT INTO vehicles_new (' + insertCols + ') SELECT ' + insertCols + ' FROM vehicles'
  );
  db.exec('DROP TABLE vehicles');
  db.exec('ALTER TABLE vehicles_new RENAME TO vehicles');
  db.pragma('foreign_keys = ON');
  console.log('Migrated vehicles.status to allow archived');
}

ensureVehiclesArchivedStatus();

function usersTableSupportsBuyer() {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'").get();
  return row && row.sql && row.sql.indexOf("'buyer'") !== -1 && row.sql.indexOf('auth_provider') !== -1;
}

function ensureUsersBuyerRole() {
  if (usersTableSupportsBuyer()) return;
  const cols = db.prepare('PRAGMA table_info(users)').all();
  const colNames = cols.map(function (c) {
    return c.name;
  });
  const newOnly = ['phone', 'google_id', 'auth_provider'].filter(function (n) {
    return colNames.indexOf(n) === -1;
  });
  const allInsertCols = colNames.concat(newOnly);
  const allSelectParts = colNames
    .map(function (name) {
      return name;
    })
    .concat(
      newOnly.map(function (n) {
        if (n === 'auth_provider') return "'email'";
        return 'NULL';
      })
    );

  db.pragma('foreign_keys = OFF');
  db.exec('DROP TABLE IF EXISTS users_new');
  db.exec(`
    CREATE TABLE IF NOT EXISTS users_new (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      full_name TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'dealer' CHECK (role IN ('dealer', 'admin', 'buyer')),
      email_verified INTEGER NOT NULL DEFAULT 0,
      phone TEXT,
      google_id TEXT UNIQUE,
      auth_provider TEXT NOT NULL DEFAULT 'email',
      avatar_url TEXT,
      created_at TEXT NOT NULL
    );
  `);
  db.exec(
    'INSERT INTO users_new (' +
      allInsertCols.join(', ') +
      ') SELECT ' +
      allSelectParts.join(', ') +
      ' FROM users'
  );
  db.exec('DROP TABLE users');
  db.exec('ALTER TABLE users_new RENAME TO users');
  db.pragma('foreign_keys = ON');
  console.log('Migrated users table for buyer role and auth columns');
}

ensureUsersBuyerRole();

// Buyer suspension lives on users (added after the users-table rebuild above).
addColumnIfMissing('users', 'suspended', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('users', 'suspension_reason', 'TEXT');
addColumnIfMissing('users', 'suspended_at', 'TEXT');

// When a listing was marked sold (for days-to-sell insights). Older sold rows get their
// last update time, which is when mark-sold happened.
addColumnIfMissing('vehicles', 'sold_at', 'TEXT');
// Admin moderation: a listing force-paused by an admin stays paused until an admin republishes it.
addColumnIfMissing('vehicles', 'admin_paused', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('vehicles', 'admin_pause_reason', 'TEXT');
addColumnIfMissing('vehicles', 'admin_paused_at', 'TEXT');

// ---- Car Trust Score (0–100) ------------------------------------------------------------
// Eight admin-checked factors plus an automatic "listing completeness" factor. The score is
// computed server-side only and cached on vehicles.trust_score for list queries.
addColumnIfMissing('vehicles', 'trust_score', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('vehicles', 'trust_updated_at', 'TEXT');
db.exec(`
  CREATE TABLE IF NOT EXISTS vehicle_verifications (
    vehicle_id INTEGER NOT NULL,
    factor TEXT NOT NULL,
    verified INTEGER NOT NULL DEFAULT 0,
    verified_by INTEGER,
    verified_at TEXT,
    notes TEXT,
    cleared_reason TEXT,
    cleared_at TEXT,
    PRIMARY KEY (vehicle_id, factor)
  )
`);
db.exec('CREATE INDEX IF NOT EXISTS idx_vehicle_verifications_vehicle ON vehicle_verifications(vehicle_id)');

// fields: vehicle columns that, when edited by the dealer, automatically clear that factor.
const TRUST_FACTORS = [
  { key: 'vin', label: 'VIN / chassis verified', points: 15, fields: ['vin', 'year', 'make', 'model'] },
  { key: 'documents', label: 'Documents verified', points: 15, fields: ['vin', 'year', 'make', 'model'] },
  { key: 'mileage', label: 'Mileage verified', points: 15, fields: ['mileage'] },
  { key: 'history', label: 'Accident / history info verified', points: 15, fields: ['description'] },
  { key: 'inspection', label: 'Physical inspection', points: 15, fields: ['year', 'make', 'model', 'trim', 'body_type', 'transmission', 'fuel_type', 'exterior_color', 'interior_color', 'drive_type', 'engine_spec'] },
  { key: 'media', label: 'Photos / video verified', points: 10, fields: ['photos'] },
  { key: 'ownership', label: 'Ownership consistency', points: 5, fields: [] },
  { key: 'service', label: 'Service history', points: 5, fields: [] }
];
const TRUST_FACTOR_MAP = {};
TRUST_FACTORS.forEach(function (f) { TRUST_FACTOR_MAP[f.key] = f; });
const TRUST_COMPLETENESS_POINTS = 5;
const TRUST_MIN_PHOTOS = 4;
const TRUST_KEY_FIELDS = ['vin', 'year', 'make', 'model', 'mileage', 'price', 'body_type', 'transmission', 'fuel_type', 'exterior_color', 'description'];
const TRUST_FIELD_LABELS = {
  vin: 'chassis number', year: 'year', make: 'make', model: 'model', trim: 'trim', mileage: 'mileage', price: 'price',
  body_type: 'body type', transmission: 'transmission', fuel_type: 'fuel type', exterior_color: 'exterior colour',
  interior_color: 'interior colour', drive_type: 'drive type', engine_spec: 'engine', description: 'description', photos: 'photos'
};

function trustTier(score) {
  if (score >= 80) return { key: 'high', label: 'Highly Verified' };
  if (score >= 60) return { key: 'verified', label: 'Verified' };
  if (score >= 40) return { key: 'partial', label: 'Partially Verified' };
  return { key: 'none', label: 'Not yet verified' };
}

function listingCompleteness(vehicle, photoCount) {
  const missing = [];
  TRUST_KEY_FIELDS.forEach(function (f) {
    const v = vehicle[f];
    const numeric = f === 'year' || f === 'mileage' || f === 'price';
    if (v == null || String(v).trim() === '' || (numeric && !(Number(v) > 0))) missing.push(f);
  });
  const photos = Number(photoCount) || 0;
  const ok = missing.length === 0 && photos >= TRUST_MIN_PHOTOS;
  return { ok: ok, points: ok ? TRUST_COMPLETENESS_POINTS : 0, max: TRUST_COMPLETENESS_POINTS, missing: missing, photo_count: photos, photos_required: TRUST_MIN_PHOTOS };
}

// Full record for one vehicle. opts.admin adds notes, who verified, and the auto-clear field list.
function getTrustRecord(vehicleId, opts) {
  const vehicle = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(vehicleId);
  if (!vehicle) return null;
  const photoCount = db.prepare('SELECT COUNT(*) AS c FROM vehicle_photos WHERE vehicle_id = ?').get(vehicleId).c;
  const rows = db.prepare('SELECT vv.*, u.full_name AS verified_by_name FROM vehicle_verifications vv LEFT JOIN users u ON u.id = vv.verified_by WHERE vv.vehicle_id = ?').all(vehicleId);
  const byKey = {};
  rows.forEach(function (r) { byKey[r.factor] = r; });
  let verifiedPoints = 0;
  let verifiedCount = 0;
  let lastVerifiedAt = null;
  const factors = TRUST_FACTORS.map(function (f) {
    const r = byKey[f.key];
    const verified = !!(r && Number(r.verified));
    if (verified) {
      verifiedPoints += f.points;
      verifiedCount += 1;
      if (r.verified_at && (!lastVerifiedAt || r.verified_at > lastVerifiedAt)) lastVerifiedAt = r.verified_at;
    }
    const out = {
      key: f.key, label: f.label, points: f.points, verified: verified,
      verified_at: verified ? r.verified_at : null,
      cleared_reason: !verified && r ? r.cleared_reason || null : null,
      cleared_at: !verified && r ? r.cleared_at || null : null
    };
    if (opts && opts.admin) {
      out.notes = r ? r.notes || '' : '';
      out.verified_by = verified ? r.verified_by : null;
      out.verified_by_name = verified ? r.verified_by_name || null : null;
      out.auto_clears_on = f.fields.map(function (x) { return TRUST_FIELD_LABELS[x] || x; });
    }
    return out;
  });
  const completeness = listingCompleteness(vehicle, photoCount);
  const score = Math.min(100, verifiedPoints + completeness.points);
  return {
    vehicle_id: vehicleId, score: score, tier: trustTier(score), factors: factors, completeness: completeness,
    verified_points: verifiedPoints, verified_count: verifiedCount, factor_count: TRUST_FACTORS.length, last_verified_at: lastVerifiedAt
  };
}

function recomputeTrustScore(vehicleId) {
  const rec = getTrustRecord(vehicleId);
  if (!rec) return null;
  db.prepare('UPDATE vehicles SET trust_score = ?, trust_updated_at = ? WHERE id = ?').run(rec.score, new Date().toISOString(), vehicleId);
  return rec.score;
}

// Dealer edited some fields: drop every verified factor that depends on them. Returns what was cleared.
function clearTrustFactorsForFields(vehicleId, changedFields) {
  if (!changedFields || !changedFields.length) return [];
  const now = new Date().toISOString();
  const cleared = [];
  TRUST_FACTORS.forEach(function (f) {
    const hit = f.fields.filter(function (x) { return changedFields.indexOf(x) !== -1; });
    if (!hit.length) return;
    const row = db.prepare('SELECT verified FROM vehicle_verifications WHERE vehicle_id = ? AND factor = ?').get(vehicleId, f.key);
    if (!row || !Number(row.verified)) return;
    const reason = 'Listing edited: ' + hit.map(function (x) { return TRUST_FIELD_LABELS[x] || x; }).join(', ') + ' changed';
    db.prepare('UPDATE vehicle_verifications SET verified = 0, verified_by = NULL, verified_at = NULL, cleared_reason = ?, cleared_at = ? WHERE vehicle_id = ? AND factor = ?')
      .run(reason, now, vehicleId, f.key);
    cleared.push({ key: f.key, label: f.label, reason: reason });
  });
  if (cleared.length) console.log('Trust factors cleared on vehicle', vehicleId, cleared.map(function (c) { return c.key; }).join(','), '-', changedFields.join(','));
  return cleared;
}

// Cleared-but-not-re-verified factors per vehicle, for the dealer's inventory notices.
function trustNoticesForDealership(dealershipId) {
  const rows = db
    .prepare('SELECT vv.vehicle_id, vv.factor, vv.cleared_reason, vv.cleared_at FROM vehicle_verifications vv JOIN vehicles v ON v.id = vv.vehicle_id WHERE v.dealership_id = ? AND vv.verified = 0 AND vv.cleared_at IS NOT NULL')
    .all(dealershipId);
  const out = {};
  rows.forEach(function (r) {
    const f = TRUST_FACTOR_MAP[r.factor];
    if (!f) return;
    (out[r.vehicle_id] = out[r.vehicle_id] || []).push({ key: r.factor, label: f.label, reason: r.cleared_reason, cleared_at: r.cleared_at });
  });
  return out;
}

function trustValuesDiffer(a, b) {
  return String(a == null ? '' : a) !== String(b == null ? '' : b);
}

// Backfill the cached score once for vehicles that never had it computed.
db.prepare('SELECT id FROM vehicles WHERE trust_updated_at IS NULL').all().forEach(function (r) { recomputeTrustScore(r.id); });

// ---- Car Value badge (deal rating) --------------------------------------------------------
// Compares an active listing's price with comparable listings (same make + model, year within
// ±N, mileage within ±M%, active or sold in the last K months). Needs at least min_comparables,
// otherwise no badge at all. Cached on the vehicle; recomputed on price changes, on admin
// changes, and daily. Settings live in app_meta so admins can tune them.
addColumnIfMissing('vehicles', 'value_rating', 'TEXT');
addColumnIfMissing('vehicles', 'value_pct', 'REAL');
addColumnIfMissing('vehicles', 'value_median', 'INTEGER');
addColumnIfMissing('vehicles', 'value_comparables', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('vehicles', 'value_updated_at', 'TEXT');
addColumnIfMissing('vehicles', 'value_excluded', 'INTEGER NOT NULL DEFAULT 0');

const CAR_VALUE_DEFAULTS = {
  enabled: true,
  min_comparables: 4,
  year_range: 2,
  mileage_pct: 40,
  great_below_pct: 10,
  good_below_pct: 3,
  fair_band_pct: 3,
  sold_months: 6
};
const CAR_VALUE_LABELS = { great: 'Great Deal', good: 'Good Deal', fair: 'Fair Price', above: 'Above Market' };
const CAR_VALUE_LIMITS = {
  min_comparables: [2, 50], year_range: [0, 10], mileage_pct: [5, 100],
  great_below_pct: [1, 60], good_below_pct: [0, 60], fair_band_pct: [0, 30], sold_months: [1, 36]
};

function loadCarValueSettings() {
  const row = db.prepare("SELECT value FROM app_meta WHERE key = 'car_value_settings'").get();
  let saved = {};
  try { saved = row && row.value ? JSON.parse(row.value) : {}; } catch (_) { saved = {}; }
  return Object.assign({}, CAR_VALUE_DEFAULTS, saved);
}
let carValueSettings = loadCarValueSettings();

// Returns { settings } or { error }.
function validateCarValueSettings(body) {
  const out = Object.assign({}, carValueSettings);
  if (body.enabled != null) out.enabled = !!body.enabled;
  const keys = Object.keys(CAR_VALUE_LIMITS);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (body[k] == null || body[k] === '') continue;
    const n = Number(body[k]);
    const lim = CAR_VALUE_LIMITS[k];
    if (!Number.isFinite(n) || n < lim[0] || n > lim[1]) return { error: k + ' must be between ' + lim[0] + ' and ' + lim[1] };
    out[k] = k === 'min_comparables' || k === 'year_range' || k === 'sold_months' ? Math.round(n) : Math.round(n * 10) / 10;
  }
  if (out.good_below_pct > out.great_below_pct) return { error: 'good_below_pct cannot be larger than great_below_pct' };
  return { settings: out };
}
function saveCarValueSettings(settings) {
  db.prepare("INSERT INTO app_meta (key, value) VALUES ('car_value_settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(JSON.stringify(settings));
  carValueSettings = settings;
}

function findCarValueComparables(v, s) {
  if (!v.make || !v.model || !(Number(v.price) > 0) || !(Number(v.year) > 0)) return [];
  const mileage = Math.max(0, Number(v.mileage) || 0);
  const lo = Math.floor(mileage * (1 - s.mileage_pct / 100));
  const hi = Math.ceil(mileage * (1 + s.mileage_pct / 100));
  const soldSince = new Date(Date.now() - s.sold_months * 30 * 24 * 60 * 60 * 1000).toISOString();
  return db
    .prepare(
      `SELECT v2.id, v2.price, v2.status
       FROM vehicles v2
       JOIN dealerships d2 ON d2.id = v2.dealership_id
       WHERE v2.id != ?
         AND LOWER(TRIM(v2.make)) = LOWER(TRIM(?)) AND LOWER(TRIM(v2.model)) = LOWER(TRIM(?))
         AND ABS(v2.year - ?) <= ?
         AND v2.mileage BETWEEN ? AND ?
         AND v2.price > 0
         AND COALESCE(v2.value_excluded, 0) = 0
         AND (
           (v2.status = 'active' AND d2.status = 'approved' AND COALESCE(d2.suspended, 0) = 0)
           OR (v2.status = 'sold' AND datetime(COALESCE(v2.sold_at, v2.updated_at, v2.created_at)) >= datetime(?))
         )`
    )
    .all(v.id, v.make, v.model, Number(v.year), s.year_range, lo, hi, soldSince);
}

function medianOf(nums) {
  const a = nums.slice().sort(function (x, y) { return x - y; });
  const mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

// Pure computation for one vehicle row. reason explains why there is no rating.
function computeCarValue(vehicle, s) {
  s = s || carValueSettings;
  const out = { rating: null, pct: null, median: null, comparables: 0, reason: null };
  if (!s.enabled) { out.reason = 'disabled'; return out; }
  if (Number(vehicle.value_excluded)) { out.reason = 'excluded'; return out; }
  if (vehicle.status !== 'active') { out.reason = 'not_active'; return out; }
  const comps = findCarValueComparables(vehicle, s);
  out.comparables = comps.length;
  if (comps.length < s.min_comparables) { out.reason = 'not_enough_comparables'; return out; }
  const median = medianOf(comps.map(function (c) { return Number(c.price); }));
  if (!(median > 0)) { out.reason = 'not_enough_comparables'; return out; }
  const pct = ((Number(vehicle.price) - median) / median) * 100;
  let rating;
  if (pct <= -s.great_below_pct) rating = 'great';
  else if (pct <= -s.good_below_pct) rating = 'good';
  else if (pct > s.fair_band_pct) rating = 'above';
  else rating = 'fair';
  out.rating = rating;
  out.pct = Math.round(pct * 10) / 10;
  out.median = Math.round(median);
  return out;
}

function recomputeCarValue(vehicleId) {
  const v = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(vehicleId);
  if (!v) return null;
  const r = computeCarValue(v);
  db.prepare('UPDATE vehicles SET value_rating = ?, value_pct = ?, value_median = ?, value_comparables = ?, value_updated_at = ? WHERE id = ?')
    .run(r.rating, r.pct, r.median, r.comparables, new Date().toISOString(), vehicleId);
  return r;
}
// A price/mileage change on one car moves the median for its siblings too.
function recomputeCarValuesForModel(make, model) {
  if (!make || !model) return 0;
  const ids = db.prepare('SELECT id FROM vehicles WHERE LOWER(TRIM(make)) = LOWER(TRIM(?)) AND LOWER(TRIM(model)) = LOWER(TRIM(?))').all(make, model);
  ids.forEach(function (r) { recomputeCarValue(r.id); });
  return ids.length;
}
function recomputeAllCarValues(why) {
  const started = Date.now();
  const ids = db.prepare("SELECT id FROM vehicles WHERE status = 'active' OR value_rating IS NOT NULL").all();
  ids.forEach(function (r) { recomputeCarValue(r.id); });
  const rated = db.prepare('SELECT COUNT(*) AS n FROM vehicles WHERE value_rating IS NOT NULL').get().n;
  console.log('Car value ratings recomputed (' + (why || 'scheduled') + '): ' + ids.length + ' listings, ' + rated + ' rated, ' + (Date.now() - started) + 'ms');
  return { recomputed: ids.length, rated: rated };
}
// What buyers see. null when the feature is off or the car has no rating.
function carValuePublic(row) {
  if (!carValueSettings.enabled || !row || !row.value_rating) return null;
  return {
    rating: row.value_rating,
    label: CAR_VALUE_LABELS[row.value_rating] || row.value_rating,
    pct: row.value_pct != null ? Number(row.value_pct) : null,
    median: row.value_median != null ? Number(row.value_median) : null,
    comparables: Number(row.value_comparables) || 0
  };
}
function carValueExplanation(vehicle, r) {
  if (r.rating) {
    const p = Math.abs(Number(r.pct));
    const dir = p < 0.5 ? 'at' : (Number(r.pct) < 0 ? Math.round(p) + '% below' : Math.round(p) + '% above');
    return 'Priced ' + dir + ' the median of ' + r.comparables + ' similar ' + (r.comparables === 1 ? 'car' : 'cars') + '.';
  }
  if (r.reason === 'not_enough_comparables') return 'Not enough similar cars to compare yet (' + r.comparables + ' of ' + carValueSettings.min_comparables + ' needed).';
  if (r.reason === 'excluded') return 'This listing is not rated.';
  if (r.reason === 'disabled') return 'Deal ratings are currently switched off.';
  return 'Only live listings are rated.';
}

recomputeAllCarValues('boot');
setInterval(function () { try { recomputeAllCarValues('daily'); } catch (e) { console.error('Car value daily recompute failed:', e); } }, 24 * 60 * 60 * 1000).unref();

// ---- Car features ------------------------------------------------------------------------
// Catalogue managed by admins (name, category, active, sort order) + a join table per vehicle.
// Features are additive information: saving them never touches trust-score verifications.
db.exec(`
  CREATE TABLE IF NOT EXISTS features (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    category TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS vehicle_features (
    vehicle_id INTEGER NOT NULL,
    feature_id INTEGER NOT NULL,
    PRIMARY KEY (vehicle_id, feature_id)
  )
`);
db.exec('CREATE INDEX IF NOT EXISTS idx_vehicle_features_feature ON vehicle_features(feature_id)');
// Per-card photo subqueries (count, first 5 URLs, primary photo) and dealer inventories (profile page, dashboards).
db.exec('CREATE INDEX IF NOT EXISTS idx_vehicle_photos_vehicle ON vehicle_photos(vehicle_id, is_primary)');
db.exec('CREATE INDEX IF NOT EXISTS idx_vehicles_dealer_status ON vehicles(dealership_id, status, published_at)');

const FEATURE_CATEGORIES = ['Comfort', 'Tech', 'Safety', 'Other'];
const FEATURE_SEED = {
  Comfort: ['A/C', 'Leather seats', 'Heated seats', 'Sunroof', 'Cruise control', 'Keyless entry', 'Power seats'],
  Tech: ['Touchscreen', 'Bluetooth', 'Apple CarPlay / Android Auto', 'Rear camera', 'Parking sensors', 'Navigation'],
  Safety: ['ABS', 'Airbags', 'Lane assist', 'Blind spot monitor'],
  Other: ['Alloy wheels', 'Fog lights', 'Roof rails']
};
if (db.prepare('SELECT COUNT(*) AS n FROM features').get().n === 0) {
  const ins = db.prepare('INSERT INTO features (name, category, active, sort_order, created_at) VALUES (?, ?, 1, ?, ?)');
  const now = new Date().toISOString();
  FEATURE_CATEGORIES.forEach(function (cat) {
    (FEATURE_SEED[cat] || []).forEach(function (name, i) { ins.run(name, cat, (i + 1) * 10, now); });
  });
  console.log('Seeded', db.prepare('SELECT COUNT(*) AS n FROM features').get().n, 'car features');
}
const FEATURE_ORDER_SQL = " CASE category WHEN 'Comfort' THEN 0 WHEN 'Tech' THEN 1 WHEN 'Safety' THEN 2 ELSE 3 END, sort_order, name COLLATE NOCASE";

function mapFeatureRow(r) {
  return { id: r.id, name: r.name, category: r.category, active: !!Number(r.active), sort_order: Number(r.sort_order) || 0 };
}
function listFeatures(includeInactive) {
  return db.prepare('SELECT * FROM features' + (includeInactive ? '' : ' WHERE active = 1') + ' ORDER BY' + FEATURE_ORDER_SQL).all().map(mapFeatureRow);
}
function getVehicleFeatures(vehicleId) {
  return db
    .prepare('SELECT f.* FROM vehicle_features vf JOIN features f ON f.id = vf.feature_id WHERE vf.vehicle_id = ? ORDER BY' + FEATURE_ORDER_SQL)
    .all(vehicleId).map(mapFeatureRow);
}
function getVehicleFeatureIds(vehicleId) {
  return db.prepare('SELECT feature_id FROM vehicle_features WHERE vehicle_id = ?').all(vehicleId).map(function (r) { return Number(r.feature_id); });
}
function parseFeatureIdList(raw) {
  const list = Array.isArray(raw) ? raw : parseCsvQueryParam(raw);
  const out = [];
  list.forEach(function (x) {
    const n = Number(x);
    if (Number.isInteger(n) && n > 0 && out.indexOf(n) === -1) out.push(n);
  });
  return out;
}

// ---- Catalog: makes, models, governorates, search settings ---------------------------------
// Admin-managed lists that power the dealer make/model dropdowns, the home brand grid and city
// chips, the quick-search pages, search suggestions and the filter panels. Served by one cached
// endpoint (GET /api/catalog). Deactivated entries disappear from new selections only.
db.exec(`
  CREATE TABLE IF NOT EXISTS catalog_makes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    short_name TEXT,
    logo_url TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS catalog_models (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    make_id INTEGER NOT NULL,
    name TEXT NOT NULL COLLATE NOCASE,
    active INTEGER NOT NULL DEFAULT 1,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    UNIQUE (make_id, name)
  )
`);
db.exec('CREATE INDEX IF NOT EXISTS idx_catalog_models_make ON catalog_models(make_id)');
db.exec(`
  CREATE TABLE IF NOT EXISTS governorates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name_ar TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    featured INTEGER NOT NULL DEFAULT 1,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )
`);

const CAR_DATA = require('./lib/car-data');
// Order the home page "Browse by Brand" grid used before the catalog existed (kept identical).
const HOME_BRAND_ORDER = [
  'Toyota', 'Hyundai', 'Kia', 'Nissan', 'Mercedes-Benz', 'BMW', 'Chevrolet', 'Honda', 'Volkswagen', 'Peugeot', 'Renault',
  'Mitsubishi', 'Chery', 'MG', 'Opel', 'Fiat', 'Skoda', 'Jeep', 'Ford', 'Suzuki', 'Mazda', 'Audi', 'Volvo',
  'Land Rover', 'Porsche', 'Subaru', 'BAIC', 'Geely', 'BYD', 'Haval', 'JAC', 'Lifan', 'Isuzu', 'Lexus'
];
const MAKE_SHORT_NAMES = { 'Mercedes-Benz': 'Mercedes' };
// Canonical governorate order (was js/carfox-quick-search.js). featured = shown as a home city chip.
const GOVERNORATE_SEED = [
  ['Cairo', 'القاهرة', 1], ['Giza', 'الجيزة', 1], ['Alexandria', 'الإسكندرية', 1], ['Qalyubia', 'القليوبية', 1],
  ['Sharqia', 'الشرقية', 1], ['Dakahlia', 'الدقهلية', 1], ['Gharbia', 'الغربية', 1], ['Monufia', 'المنوفية', 1],
  ['Beheira', 'البحيرة', 0], ['Kafr El Sheikh', 'كفر الشيخ', 0], ['Damietta', 'دمياط', 0], ['Port Said', 'بورسعيد', 1],
  ['Ismailia', 'الإسماعيلية', 1], ['Suez', 'السويس', 1], ['Faiyum', 'الفيوم', 1], ['Beni Suef', 'بني سويف', 1],
  ['Minya', 'المنيا', 1], ['Asyut', 'أسيوط', 1], ['Sohag', 'سوهاج', 1], ['Qena', 'قنا', 1], ['Luxor', 'الأقصر', 1],
  ['Aswan', 'أسوان', 1], ['Red Sea', 'البحر الأحمر', 0], ['New Valley', 'الوادي الجديد', 0], ['Matrouh', 'مطروح', 0],
  ['North Sinai', 'شمال سيناء', 0], ['South Sinai', 'جنوب سيناء', 0]
];

(function seedCatalog() {
  const now = new Date().toISOString();
  if (db.prepare('SELECT COUNT(*) AS n FROM catalog_makes').get().n === 0) {
    const names = [];
    function addName(n) {
      const t = String(n || '').trim();
      if (!t) return;
      if (!names.some(function (x) { return x.toLowerCase() === t.toLowerCase(); })) names.push(t);
    }
    HOME_BRAND_ORDER.forEach(addName);
    CAR_DATA.MAKES.forEach(addName);
    db.prepare("SELECT DISTINCT TRIM(make) AS make FROM vehicles WHERE make IS NOT NULL AND TRIM(make) != '' ORDER BY LOWER(TRIM(make))").all()
      .forEach(function (r) { addName(r.make); });
    const insMake = db.prepare('INSERT INTO catalog_makes (name, short_name, logo_url, active, sort_order, created_at) VALUES (?, ?, NULL, 1, ?, ?)');
    const insModel = db.prepare('INSERT INTO catalog_models (make_id, name, active, sort_order, created_at) VALUES (?, ?, 1, ?, ?)');
    names.forEach(function (name, i) {
      const makeId = insMake.run(name, MAKE_SHORT_NAMES[name] || null, (i + 1) * 10, now).lastInsertRowid;
      const models = [];
      function addModel(m) {
        const t = String(m || '').trim();
        if (!t) return;
        if (!models.some(function (x) { return x.toLowerCase() === t.toLowerCase(); })) models.push(t);
      }
      (CAR_DATA.MODELS_BY_MAKE[name] || []).forEach(addModel);
      db.prepare("SELECT DISTINCT TRIM(model) AS model FROM vehicles WHERE LOWER(TRIM(make)) = LOWER(?) AND model IS NOT NULL AND TRIM(model) != '' ORDER BY LOWER(TRIM(model))").all(name)
        .forEach(function (r) { addModel(r.model); });
      models.forEach(function (m, j) { insModel.run(makeId, m, (j + 1) * 10, now); });
    });
    console.log('Seeded catalog:', names.length, 'makes,', db.prepare('SELECT COUNT(*) AS n FROM catalog_models').get().n, 'models');
  }
  if (db.prepare('SELECT COUNT(*) AS n FROM governorates').get().n === 0) {
    const ins = db.prepare('INSERT INTO governorates (name, name_ar, active, featured, sort_order, created_at) VALUES (?, ?, 1, ?, ?, ?)');
    GOVERNORATE_SEED.forEach(function (g, i) { ins.run(g[0], g[1], g[2], (i + 1) * 10, now); });
    db.prepare("SELECT DISTINCT TRIM(governorate) AS g FROM dealerships WHERE governorate IS NOT NULL AND TRIM(governorate) != ''").all()
      .forEach(function (r, i) {
        // Non-canonical values already used by a dealer are kept but inactive (admins can activate them).
        if (!db.prepare('SELECT id FROM governorates WHERE name = ?').get(r.g)) {
          db.prepare('INSERT INTO governorates (name, name_ar, active, featured, sort_order, created_at) VALUES (?, NULL, 0, 0, ?, ?)').run(r.g, 1000 + i * 10, now);
        }
      });
    console.log('Seeded governorates:', db.prepare('SELECT COUNT(*) AS n FROM governorates').get().n);
  }
})();

const SEARCH_SECTION_KEYS = ['condition', 'body_type', 'transmission', 'fuel_type', 'color', 'features', 'mileage'];
const SEARCH_SETTINGS_DEFAULTS = {
  sections: { condition: true, body_type: true, transmission: true, fuel_type: true, color: true, features: true, mileage: true },
  price_picks: [
    { label: 'Under 300,000', min: null, max: 300000 },
    { label: '300,000 – 600,000', min: 300000, max: 600000 },
    { label: '600,000 – 1,000,000', min: 600000, max: 1000000 },
    { label: '1,000,000 – 2,000,000', min: 1000000, max: 2000000 },
    { label: '2,000,000 and up', min: 2000000, max: null }
  ],
  mileage_picks: [
    { label: 'Under 20,000 km', min: null, max: 20000 },
    { label: '20,000 – 50,000 km', min: 20000, max: 50000 },
    { label: '50,000 – 100,000 km', min: 50000, max: 100000 },
    { label: '100,000 – 150,000 km', min: 100000, max: 150000 },
    { label: '150,000 km and up', min: 150000, max: null }
  ]
};
function loadSearchSettings() {
  const row = db.prepare("SELECT value FROM app_meta WHERE key = 'search_settings'").get();
  let saved = {};
  try { saved = row && row.value ? JSON.parse(row.value) : {}; } catch (_) { saved = {}; }
  return {
    sections: Object.assign({}, SEARCH_SETTINGS_DEFAULTS.sections, saved.sections || {}),
    price_picks: Array.isArray(saved.price_picks) && saved.price_picks.length ? saved.price_picks : SEARCH_SETTINGS_DEFAULTS.price_picks,
    mileage_picks: Array.isArray(saved.mileage_picks) && saved.mileage_picks.length ? saved.mileage_picks : SEARCH_SETTINGS_DEFAULTS.mileage_picks
  };
}
let searchSettings = loadSearchSettings();
function validatePicks(list, what) {
  if (!Array.isArray(list) || !list.length || list.length > 10) return { error: what + ' must have between 1 and 10 rows' };
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const p = list[i] || {};
    const label = String(p.label == null ? '' : p.label).trim();
    if (!label || label.length > 40) return { error: what + ' row ' + (i + 1) + ': label is required (max 40 characters)' };
    const min = p.min == null || p.min === '' ? null : Number(p.min);
    const max = p.max == null || p.max === '' ? null : Number(p.max);
    if ((min != null && (!Number.isInteger(min) || min < 0)) || (max != null && (!Number.isInteger(max) || max < 0))) return { error: what + ' row ' + (i + 1) + ': min and max must be whole numbers' };
    if (min == null && max == null) return { error: what + ' row ' + (i + 1) + ': set a min or a max' };
    if (min != null && max != null && min >= max) return { error: what + ' row ' + (i + 1) + ': min must be below max' };
    out.push({ label: label, min: min, max: max });
  }
  return { picks: out };
}
function validateSearchSettings(body) {
  const out = { sections: Object.assign({}, searchSettings.sections), price_picks: searchSettings.price_picks, mileage_picks: searchSettings.mileage_picks };
  if (body.sections && typeof body.sections === 'object') {
    SEARCH_SECTION_KEYS.forEach(function (k) { if (body.sections[k] != null) out.sections[k] = !!body.sections[k]; });
  }
  if (body.price_picks != null) { const v = validatePicks(body.price_picks, 'Price quick picks'); if (v.error) return v; out.price_picks = v.picks; }
  if (body.mileage_picks != null) { const v = validatePicks(body.mileage_picks, 'Mileage quick picks'); if (v.error) return v; out.mileage_picks = v.picks; }
  return { settings: out };
}
function saveSearchSettings(settings) {
  db.prepare("INSERT INTO app_meta (key, value) VALUES ('search_settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(settings));
  searchSettings = settings;
  invalidateCatalog();
}

let catalogVersion = 1;
let catalogCache = null;
function invalidateCatalog() { catalogCache = null; catalogVersion += 1; }
function buildPublicCatalog() {
  const makes = db.prepare('SELECT * FROM catalog_makes WHERE active = 1 ORDER BY sort_order, name COLLATE NOCASE').all();
  const models = db.prepare('SELECT * FROM catalog_models WHERE active = 1 ORDER BY make_id, sort_order, name COLLATE NOCASE').all();
  const byMake = {};
  models.forEach(function (m) { (byMake[m.make_id] = byMake[m.make_id] || []).push({ id: m.id, name: m.name }); });
  const governorates = db.prepare('SELECT * FROM governorates WHERE active = 1 ORDER BY sort_order, name COLLATE NOCASE').all()
    .map(function (g) { return { id: g.id, name: g.name, name_ar: g.name_ar || null, featured: !!Number(g.featured) }; });
  return {
    version: catalogVersion,
    makes: makes.map(function (m) { return { id: m.id, name: m.name, short_name: m.short_name || null, logo_url: m.logo_url || null, models: byMake[m.id] || [] }; }),
    governorates: governorates,
    search: searchSettings
  };
}
function getPublicCatalog() {
  if (!catalogCache) catalogCache = buildPublicCatalog();
  return catalogCache;
}
function catalogFindMake(name) {
  const key = String(name || '').trim().toLowerCase();
  return getPublicCatalog().makes.find(function (m) { return m.name.toLowerCase() === key; }) || null;
}
function catalogMakeLogo(name) {
  const m = catalogFindMake(name);
  return m && m.logo_url ? m.logo_url : null;
}
db.exec("UPDATE vehicles SET sold_at = COALESCE(updated_at, created_at) WHERE status = 'sold' AND sold_at IS NULL");

// Grandfather in everyone who signed up before email verification existed.
// Runs only ONCE (guarded by app_meta) so it doesn't auto-verify future
// pending signups on later restarts. Only NEW signups need to verify.
db.exec(`
  CREATE TABLE IF NOT EXISTS app_meta (
    key TEXT PRIMARY KEY,
    value TEXT
  )
`);
(function grandfatherEmailVerification() {
  const done = db.prepare("SELECT value FROM app_meta WHERE key = 'email_verification_grandfathered'").get();
  if (done) return;
  db.exec(`UPDATE users SET email_verified = 1 WHERE email_verified IS NULL OR email_verified = 0`);
  db.prepare("INSERT INTO app_meta (key, value) VALUES ('email_verification_grandfathered', ?)").run(new Date().toISOString());
  console.log('Grandfathered existing users as email-verified');
})();

function ensureMessagingTables() {
  try {
    const { runMessagingMigration } = require('./db/migrate-add-messaging');
    const result = runMessagingMigration(db, { silent: true, quietIndexes: true });
    if (result.created.length) {
      console.log('Messaging tables created:', result.created.join(', '));
    }
  } catch (err) {
    console.error('Messaging schema ensure failed:', err);
  }
}

ensureMessagingTables();

// When the dealer was last emailed about a conversation (anti-spam: at most one email per hour).
addColumnIfMissing('conversations', 'dealer_notified_at', 'TEXT');
// Same for the buyer: when they were last emailed about a dealer reply in this conversation.
addColumnIfMissing('conversations', 'buyer_notified_at', 'TEXT');

// Per-user email preferences (Account → Notifications). 1 = on (default).
//   notify_messages   buyer: a dealer replied · dealer: a buyer sent a message
//   notify_inquiries  dealer: a new inquiry arrived
//   notify_saved_cars buyer: price drops / sold on saved cars (preference stored; sending comes later)
addColumnIfMissing('users', 'notify_messages', 'INTEGER NOT NULL DEFAULT 1');
addColumnIfMissing('users', 'notify_inquiries', 'INTEGER NOT NULL DEFAULT 1');
addColumnIfMissing('users', 'notify_saved_cars', 'INTEGER NOT NULL DEFAULT 1');
// Epoch seconds of the last password change. Admin tokens issued before it are rejected (requireAdmin /
// requestIsAdmin), so changing the admin password signs out every other admin session.
addColumnIfMissing('users', 'password_changed_at', 'INTEGER');

// Dealer accounts are invite-only: an admin creates the dealer (random unusable password, invite_pending = 1)
// and an emailed single-use link (/dealer/set-password.html#token=…, 48h) lets them choose a password.
// Only the SHA-256 of the token is stored. A resend revokes earlier links.
addColumnIfMissing('users', 'invite_pending', 'INTEGER NOT NULL DEFAULT 0');
db.exec(`
  CREATE TABLE IF NOT EXISTS dealer_invites (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    token_hash TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    revoked_at TEXT,
    created_by INTEGER,
    email_status TEXT,
    email_error TEXT
  )
`);
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_dealer_invites_token ON dealer_invites(token_hash)');
db.exec('CREATE INDEX IF NOT EXISTS idx_dealer_invites_user ON dealer_invites(user_id)');

// Buyer saved cars. Created here (not only in db/migrate-add-saved-cars.js) so a fresh
// or production database gets the table without a manual migration step.
db.exec(`
  CREATE TABLE IF NOT EXISTS saved_cars (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    buyer_id INTEGER NOT NULL,
    vehicle_id INTEGER NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(buyer_id, vehicle_id),
    FOREIGN KEY (buyer_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (vehicle_id) REFERENCES vehicles(id) ON DELETE CASCADE
  );
`);

// ─── Seed test accounts ───────────────────────────────────────────────────────
// These accounts are created automatically on every startup so you never need
// to re-register after a redeploy. Passwords are fixed and memorable.
//
//  Admin  : admin@carfox.com    / Admin1234!    (local dev only — see below)
//  Dealer : dealer@carfox.com   / Dealer1234!   (approved, ready to list cars)
//  Buyer  : buyer@carfox.com    / Buyer1234!
//
// Production (NODE_ENV=production or RENDER set) never seeds a known admin password: the admin is created
// only when ADMIN_SEED_PASSWORD is set (and passes the password rules), otherwise admin seeding is skipped.
// The seed only runs when the account is missing, so it never overwrites an existing admin's password.
// ─────────────────────────────────────────────────────────────────────────────
const IS_PRODUCTION = process.env.NODE_ENV === 'production' || !!process.env.RENDER;
if (IS_PRODUCTION && !process.env.JWT_SECRET) {
  console.error('WARNING: JWT_SECRET is not set; tokens are signed with the public dev secret. Set JWT_SECRET now.');
}
(function seedTestAccounts() {
  const now = new Date().toISOString();

  // Admin
  const adminEmail = 'admin@carfox.com';
  if (!db.prepare('SELECT id FROM users WHERE email = ?').get(adminEmail)) {
    let adminSeedPassword = null;
    if (!IS_PRODUCTION) {
      adminSeedPassword = 'Admin1234!';
    } else if (process.env.ADMIN_SEED_PASSWORD) {
      const pw = String(process.env.ADMIN_SEED_PASSWORD);
      if (pw === 'Admin1234!' || pw.length < 12 || !/[0-9]/.test(pw) || !/[A-Z]/.test(pw) || !/[a-z]/.test(pw) || !/[^A-Za-z0-9]/.test(pw)) {
        console.warn('ADMIN_SEED_PASSWORD is too weak (12+ chars with upper, lower, number and symbol; not the dev default); admin seeding skipped.');
      } else {
        adminSeedPassword = pw;
      }
    } else {
      console.warn('Admin account ' + adminEmail + ' is missing and ADMIN_SEED_PASSWORD is not set; admin seeding skipped.');
    }
    if (adminSeedPassword) {
      db.prepare(
        "INSERT INTO users (email, password_hash, full_name, role, email_verified, auth_provider, created_at) VALUES (?, ?, ?, 'admin', 1, 'email', ?)"
      ).run(adminEmail, bcrypt.hashSync(adminSeedPassword, 10), 'CarFox Admin', now);
      console.log('Seeded admin account:', adminEmail);
    }
  }

  // Dealer
  const dealerEmail = 'dealer@carfox.com';
  if (!db.prepare('SELECT id FROM users WHERE email = ?').get(dealerEmail)) {
    db.prepare(
      "INSERT INTO users (email, password_hash, full_name, role, email_verified, auth_provider, created_at) VALUES (?, ?, ?, 'dealer', 1, 'email', ?)"
    ).run(dealerEmail, bcrypt.hashSync('Dealer1234!', 10), 'Test Dealer', now);
    const dealerUser = db.prepare('SELECT id FROM users WHERE email = ?').get(dealerEmail);
    db.prepare(
      "INSERT INTO dealerships (user_id, business_name, license_number, address, city, state, zip, phone, status, governorate, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'approved', ?, ?)"
    ).run(dealerUser.id, 'Test Dealership', 'LIC-001', '123 Test St', 'Cairo', 'Cairo', '11511', '01000000000', 'Cairo', now);
    console.log('Seeded dealer account:', dealerEmail);
  }

  // Buyer
  const buyerEmail = 'buyer@carfox.com';
  if (!db.prepare('SELECT id FROM users WHERE email = ?').get(buyerEmail)) {
    db.prepare(
      "INSERT INTO users (email, password_hash, full_name, role, email_verified, auth_provider, created_at) VALUES (?, ?, ?, 'buyer', 1, 'email', ?)"
    ).run(buyerEmail, bcrypt.hashSync('Buyer1234!', 10), 'Test Buyer', now);
    console.log('Seeded buyer account:', buyerEmail);
  }
})();
// ─────────────────────────────────────────────────────────────────────────────

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function signToken(userRow) {
  return jwt.sign(
    { sub: userRow.id, email: userRow.email },
    JWT_SECRET,
    { expiresIn: '30d' }
  );
}

// ---- Admin sessions are separate from the site (buyer/dealer) session ----
// Admin tokens are issued only by POST /api/admin/login, carry the 'carfox-admin' audience and expire after
// 12h. requireAdmin accepts nothing else, and every site-token check (verifySiteToken / the require* middleware)
// rejects admin tokens, so the two sessions can live side by side in one browser without crossing over.
const ADMIN_AUDIENCE = 'carfox-admin';
const ADMIN_TOKEN_TTL_SECONDS = 12 * 60 * 60;
function signAdminToken(userRow) {
  return jwt.sign(
    { sub: userRow.id, email: userRow.email, scope: 'admin' },
    JWT_SECRET,
    { expiresIn: ADMIN_TOKEN_TTL_SECONDS, audience: ADMIN_AUDIENCE }
  );
}
function isAdminTokenPayload(decoded) {
  const aud = decoded && decoded.aud;
  return aud === ADMIN_AUDIENCE || (Array.isArray(aud) && aud.indexOf(ADMIN_AUDIENCE) !== -1);
}
// Site (buyer/dealer) token: valid signature and NOT an admin token. Throws otherwise.
function verifySiteToken(token) {
  const decoded = jwt.verify(token, JWT_SECRET);
  if (isAdminTokenPayload(decoded)) throw new Error('Admin tokens are not valid on site routes');
  return decoded;
}

async function sendVerificationEmail(user) {
  const code = Math.floor(100000 + Math.random() * 900000).toString();
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(); // 24 hours
  db.prepare(
    'INSERT INTO email_verification_tokens (user_id, token, expires_at, created_at) VALUES (?, ?, ?, ?)'
  ).run(user.id, code, expiresAt, new Date().toISOString());

  await resend.emails.send({
    from: 'CarFox <noreply@mawtiq.online>',
    to: user.email,
    subject: 'Verify your CarFox account',
    html: `
      <div style="font-family:sans-serif;max-width:480px;margin:auto;padding:32px">
        <h2 style="color:#f97316">Verify your CarFox account</h2>
        <p>Hi ${user.full_name || user.fullName || 'there'},</p>
        <p>Enter this code in the app to verify your email:</p>
        <div style="font-size:42px;font-weight:bold;letter-spacing:12px;color:#0f1f3d;background:#f3f4f6;padding:24px;border-radius:12px;text-align:center;margin:16px 0">
          ${code}
        </div>
        <p style="color:#999;font-size:13px">This code expires in 24 hours. If you didn't sign up for CarFox, ignore this email.</p>
      </div>
    `
  });

  return code;
}

async function sendDealerDecisionEmail(dealershipId, decision, reason) {
  const row = db
    .prepare(
      'SELECT d.business_name, u.email, u.full_name FROM dealerships d JOIN users u ON u.id = d.user_id WHERE d.id = ?'
    )
    .get(dealershipId);
  if (!row || !row.email) return;
  const appUrl = String(process.env.APP_URL || '').replace(new RegExp('/+$'), '');
  const approved = decision === 'approved';
  const subject = approved
    ? 'Your CarFox dealer account is approved'
    : 'Update on your CarFox dealer application';
  const body = approved
    ? '<p>Good news: <strong>' + escapeHtmlForEmail(row.business_name) + '</strong> has been approved. ' +
      'You can now sign in and start listing vehicles.</p>' +
      (appUrl
        ? '<p><a href="' + appUrl + '/dealer/login.html" style="display:inline-block;background:#1d4ed8;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:bold">Sign in to your dashboard</a></p>'
        : '')
    : '<p>Unfortunately we could not approve <strong>' + escapeHtmlForEmail(row.business_name) + '</strong> at this time.</p>' +
      (reason ? '<p><strong>Reason:</strong> ' + escapeHtmlForEmail(reason) + '</p>' : '') +
      '<p>If you believe this is a mistake or can provide additional documentation, reply to this email.</p>';

  await resend.emails.send({
    from: 'CarFox <noreply@mawtiq.online>',
    to: row.email,
    subject: subject,
    html:
      '<div style="font-family:sans-serif;max-width:480px;margin:auto;padding:32px">' +
      '<h2 style="color:#f97316">' + subject + '</h2>' +
      '<p>Hi ' + escapeHtmlForEmail(row.full_name || 'there') + ',</p>' +
      body +
      '<p style="color:#999;font-size:13px">CarFox &middot; Verified dealers only</p>' +
      '</div>'
  });
}

async function sendSuspensionEmail(opts) {
  if (!opts || !opts.email) return;
  const reason = opts.reason ? String(opts.reason).trim() : '';
  const subject = opts.suspended
    ? 'Your CarFox account has been suspended'
    : 'Your CarFox account has been reinstated';
  const body = opts.suspended
    ? '<p>Your ' + (opts.kind === 'dealer' ? 'dealer' : 'buyer') + ' account' +
      (opts.businessName ? ' (<strong>' + escapeHtmlForEmail(opts.businessName) + '</strong>)' : '') +
      ' has been suspended.</p>' +
      (reason ? '<p><strong>Reason:</strong> ' + escapeHtmlForEmail(reason) + '</p>' : '') +
      (opts.kind === 'dealer'
        ? '<p>While suspended, your listings are hidden from buyers and you cannot publish, edit or message. You can still sign in to see this notice.</p>'
        : '<p>While suspended, you cannot message dealers or send inquiries. You can still sign in and browse.</p>') +
      '<p>If you believe this is a mistake, reply to this email to contact support.</p>'
    : '<p>Your account has been reinstated. Everything is back to how it was' +
      (opts.kind === 'dealer' ? ', including your listings' : '') + '.</p>';
  await resend.emails.send({
    from: 'CarFox <noreply@mawtiq.online>',
    to: opts.email,
    subject: subject,
    html:
      '<div style="font-family:sans-serif;max-width:480px;margin:auto;padding:32px">' +
      '<h2 style="color:#f97316">' + subject + '</h2>' +
      '<p>Hi ' + escapeHtmlForEmail(opts.name || 'there') + ',</p>' +
      body +
      '<p style="color:#999;font-size:13px">CarFox &middot; Verified dealers only</p>' +
      '</div>'
  });
}

async function sendListingModerationEmail(opts) {
  if (!opts || !opts.email) return;
  const base = appBaseUrl();
  const link = base ? base + '/dealer/inventory.html' : '';
  const title = escapeHtmlForEmail(opts.carTitle || 'your listing');
  const subject = opts.unpublished
    ? 'Your listing was paused by CarFox: ' + (opts.carTitle || 'listing')
    : 'Your listing is live again: ' + (opts.carTitle || 'listing');
  const body = opts.unpublished
    ? '<p>Your listing <strong>' + title + '</strong> has been paused by the CarFox team and is no longer visible to buyers.</p>' +
      (opts.reason ? '<p><strong>Reason:</strong> ' + escapeHtmlForEmail(opts.reason) + '</p>' : '') +
      '<p>You can still edit the listing to fix the issue, but it can only be republished by CarFox. Reply to this email once it is ready for review, or if you believe this is a mistake.</p>'
    : '<p>Your listing <strong>' + title + '</strong> has been reviewed and is visible to buyers again.</p>';
  await resend.emails.send({
    from: 'CarFox <noreply@mawtiq.online>',
    to: opts.email,
    subject: subject,
    html: emailShell(
      escapeHtmlForEmail(subject),
      '<p>Hi ' + escapeHtmlForEmail(opts.dealerName || 'there') + ',</p>' + body +
      (link ? '<p><a href="' + link + '" style="display:inline-block;background:#1d4ed8;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:bold">Open my inventory</a></p>' : '')
    )
  });
}

function appBaseUrl() {
  return String(process.env.APP_URL || '').replace(new RegExp('/+$'), '');
}

function emailShell(title, innerHtml) {
  return (
    '<div style="font-family:sans-serif;max-width:480px;margin:auto;padding:32px">' +
    '<h2 style="color:#f97316">' + title + '</h2>' +
    innerHtml +
    '<p style="color:#999;font-size:13px">CarFox &middot; Verified dealers only</p>' +
    '</div>'
  );
}

async function sendPasswordResetEmail(user, code) {
  await resend.emails.send({
    from: 'CarFox <noreply@mawtiq.online>',
    to: user.email,
    subject: 'Your CarFox password reset code',
    html: emailShell(
      'Reset your password',
      '<p>Hi ' + escapeHtmlForEmail(user.full_name || 'there') + ',</p>' +
      '<p>Enter this code on the reset page to choose a new password:</p>' +
      '<div style="font-size:42px;font-weight:bold;letter-spacing:12px;color:#0f1f3d;background:#f3f4f6;padding:24px;border-radius:12px;text-align:center;margin:16px 0">' + code + '</div>' +
      '<p style="color:#999;font-size:13px">This code expires in 15 minutes and can be used once. If you did not ask to reset your password, you can ignore this email.</p>'
    )
  });
}

async function sendDealerMessageEmail(opts) {
  const base = appBaseUrl();
  const link = base ? base + '/dealer/chat.html?conversation=' + opts.conversationId : '';
  const subject = 'New message from ' + opts.buyerFirstName + (opts.carTitle ? ' about your ' + opts.carTitle : '');
  await resend.emails.send({
    from: 'CarFox <noreply@mawtiq.online>',
    to: opts.email,
    subject: subject,
    html: emailShell(
      escapeHtmlForEmail(subject),
      '<p>Hi ' + escapeHtmlForEmail(opts.dealerName || 'there') + ',</p>' +
      '<p><strong>' + escapeHtmlForEmail(opts.buyerFirstName) + '</strong> sent you a message' +
      (opts.carTitle ? ' about your <strong>' + escapeHtmlForEmail(opts.carTitle) + '</strong>' : '') + ':</p>' +
      (opts.preview ? '<blockquote style="margin:12px 0;padding:12px 16px;background:#f3f4f6;border-left:4px solid #1d4ed8;border-radius:8px;color:#111">' + escapeHtmlForEmail(opts.preview) + '</blockquote>' : '') +
      (link ? '<p><a href="' + link + '" style="display:inline-block;background:#1d4ed8;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:bold">Open conversation</a></p>' : '') +
      '<p style="color:#999;font-size:13px">You will get at most one email per conversation per hour.' +
      (base ? ' <a href="' + base + '/dealer/account.html#notifications" style="color:#999">Email settings</a>' : '') + '</p>'
    )
  });
}

// Buyer: a dealer replied in a conversation (link opens the buyer chat).
async function sendBuyerReplyEmail(opts) {
  const base = appBaseUrl();
  const link = base ? base + '/buyer/chat.html?conversation=' + opts.conversationId : '';
  const subject = opts.dealerName + ' replied' + (opts.carTitle ? ' about the ' + opts.carTitle : '');
  await resend.emails.send({
    from: 'CarFox <noreply@mawtiq.online>',
    to: opts.email,
    subject: subject,
    html: emailShell(
      escapeHtmlForEmail(subject),
      '<p>Hi ' + escapeHtmlForEmail(opts.buyerName || 'there') + ',</p>' +
      '<p><strong>' + escapeHtmlForEmail(opts.dealerName) + '</strong> replied to your message' +
      (opts.carTitle ? ' about the <strong>' + escapeHtmlForEmail(opts.carTitle) + '</strong>' : '') + ':</p>' +
      (opts.preview ? '<blockquote style="margin:12px 0;padding:12px 16px;background:#f3f4f6;border-left:4px solid #1d4ed8;border-radius:8px;color:#111">' + escapeHtmlForEmail(opts.preview) + '</blockquote>' : '') +
      (link ? '<p><a href="' + link + '" style="display:inline-block;background:#1d4ed8;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:bold">Open conversation</a></p>' : '') +
      '<p style="color:#999;font-size:13px">You will get at most one email per conversation per hour.' +
      (base ? ' <a href="' + base + '/buyer/account.html#notifications" style="color:#999">Email settings</a>' : '') + '</p>'
    )
  });
}

async function sendDealerInquiryEmail(opts) {
  const base = appBaseUrl();
  const link = base ? base + '/dealer/inquiries.html' : '';
  const subject = 'New inquiry from ' + opts.buyerFirstName + (opts.carTitle ? ' about your ' + opts.carTitle : '');
  await resend.emails.send({
    from: 'CarFox <noreply@mawtiq.online>',
    to: opts.email,
    subject: subject,
    html: emailShell(
      escapeHtmlForEmail(subject),
      '<p>Hi ' + escapeHtmlForEmail(opts.dealerName || 'there') + ',</p>' +
      '<p><strong>' + escapeHtmlForEmail(opts.buyerFirstName) + '</strong> sent an inquiry' +
      (opts.carTitle ? ' about your <strong>' + escapeHtmlForEmail(opts.carTitle) + '</strong>' : '') + ':</p>' +
      '<blockquote style="margin:12px 0;padding:12px 16px;background:#f3f4f6;border-left:4px solid #1d4ed8;border-radius:8px;color:#111">' + escapeHtmlForEmail(opts.preview) + '</blockquote>' +
      (opts.buyerPhone ? '<p>Phone: ' + escapeHtmlForEmail(opts.buyerPhone) + '</p>' : '') +
      (link ? '<p><a href="' + link + '" style="display:inline-block;background:#1d4ed8;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:bold">View inquiries</a></p>' : '')
    )
  });
}

const DEALER_NOTIFY_WINDOW_MS = 60 * 60 * 1000;

function firstNameOf(user) {
  const full = user && (user.full_name || user.fullName) ? String(user.full_name || user.fullName).trim() : '';
  return full ? full.split(/\s+/)[0] : 'a buyer';
}

function carTitleFor(vehicleId) {
  if (!vehicleId) return '';
  const v = db.prepare('SELECT year, make, model FROM vehicles WHERE id = ?').get(vehicleId);
  return v ? [v.year, v.make, v.model].filter(Boolean).join(' ') : '';
}

// Email the dealer about a buyer's message, at most once per conversation per hour.
function notifyDealerOfNewMessage(conversation, message, buyer) {
  try {
    const now = Date.now();
    const row = db.prepare('SELECT dealer_notified_at FROM conversations WHERE id = ?').get(conversation.id);
    const last = row && row.dealer_notified_at ? Date.parse(row.dealer_notified_at) : 0;
    if (last && now - last < DEALER_NOTIFY_WINDOW_MS) {
      console.log('Dealer email skipped for conversation ' + conversation.id + ' (last sent ' + Math.round((now - last) / 60000) + ' min ago)');
      return;
    }
    const dealer = db
      .prepare('SELECT d.id, d.business_name, d.suspended, u.email, u.full_name, COALESCE(u.notify_messages, 1) AS notify_messages FROM dealerships d JOIN users u ON u.id = d.user_id WHERE d.id = ?')
      .get(conversation.dealership_id);
    if (!dealer || !dealer.email || dealer.suspended) return;
    if (!Number(dealer.notify_messages)) {
      console.log('Dealer email skipped for conversation ' + conversation.id + ' (message emails turned off)');
      return;
    }
    db.prepare('UPDATE conversations SET dealer_notified_at = ? WHERE id = ?').run(new Date(now).toISOString(), conversation.id);
    const preview = message && message.body ? String(message.body).slice(0, 300) : (message && message.has_attachments ? '[Attachment]' : '');
    sendDealerMessageEmail({
      email: dealer.email,
      dealerName: dealer.full_name,
      buyerFirstName: firstNameOf(buyer),
      carTitle: carTitleFor(conversation.vehicle_id),
      preview: preview,
      conversationId: conversation.id
    })
      .then(function () { console.log('Dealer email sent to ' + dealer.email + ' for conversation ' + conversation.id); })
      .catch(function (err) { console.error('Dealer message email failed:', err); });
  } catch (err) {
    console.error('notifyDealerOfNewMessage failed:', err);
  }
}

// Email the buyer about a dealer's reply, at most once per conversation per hour, when they keep the
// "dealer replies" email on (Account → Notifications).
function notifyBuyerOfDealerReply(conversation, message) {
  try {
    const now = Date.now();
    const row = db.prepare('SELECT buyer_notified_at FROM conversations WHERE id = ?').get(conversation.id);
    const last = row && row.buyer_notified_at ? Date.parse(row.buyer_notified_at) : 0;
    if (last && now - last < DEALER_NOTIFY_WINDOW_MS) {
      console.log('Buyer email skipped for conversation ' + conversation.id + ' (last sent ' + Math.round((now - last) / 60000) + ' min ago)');
      return;
    }
    const buyer = db
      .prepare('SELECT id, email, full_name, COALESCE(suspended, 0) AS suspended, COALESCE(notify_messages, 1) AS notify_messages FROM users WHERE id = ?')
      .get(conversation.buyer_id);
    if (!buyer || !buyer.email || Number(buyer.suspended)) return;
    if (!Number(buyer.notify_messages)) {
      console.log('Buyer email skipped for conversation ' + conversation.id + ' (reply emails turned off)');
      return;
    }
    const dealer = db.prepare('SELECT business_name FROM dealerships WHERE id = ?').get(conversation.dealership_id);
    db.prepare('UPDATE conversations SET buyer_notified_at = ? WHERE id = ?').run(new Date(now).toISOString(), conversation.id);
    const preview = message && message.body ? String(message.body).slice(0, 300) : (message && message.has_attachments ? '[Attachment]' : '');
    sendBuyerReplyEmail({
      email: buyer.email,
      buyerName: firstNameOf(buyer) === 'a buyer' ? '' : firstNameOf(buyer),
      dealerName: (dealer && dealer.business_name) || 'The dealer',
      carTitle: carTitleFor(conversation.vehicle_id),
      preview: preview,
      conversationId: conversation.id
    })
      .then(function () { console.log('Buyer reply email sent to ' + buyer.email + ' for conversation ' + conversation.id); })
      .catch(function (err) { console.error('Buyer reply email failed:', err); });
  } catch (err) {
    console.error('notifyBuyerOfDealerReply failed:', err);
  }
}

// Email the dealer about an inquiry, at most once per buyer per dealership per hour.
function notifyDealerOfInquiry(dealershipId, vehicleId, buyer, messageText, buyerPhone, createdAt) {
  try {
    const since = new Date(Date.now() - DEALER_NOTIFY_WINDOW_MS).toISOString();
    const prior = db
      .prepare('SELECT COUNT(*) AS c FROM inquiries WHERE dealership_id = ? AND LOWER(buyer_email) = ? AND created_at >= ? AND created_at < ?')
      .get(dealershipId, String(buyer.email || '').toLowerCase(), since, createdAt).c;
    if (prior > 0) {
      console.log('Dealer inquiry email skipped for dealership ' + dealershipId + ' (' + prior + ' inquiry from same buyer in the last hour)');
      return;
    }
    const dealer = db
      .prepare('SELECT d.id, d.business_name, d.suspended, u.email, u.full_name, COALESCE(u.notify_inquiries, 1) AS notify_inquiries FROM dealerships d JOIN users u ON u.id = d.user_id WHERE d.id = ?')
      .get(dealershipId);
    if (!dealer || !dealer.email || dealer.suspended) return;
    if (!Number(dealer.notify_inquiries)) {
      console.log('Dealer inquiry email skipped for dealership ' + dealershipId + ' (inquiry emails turned off)');
      return;
    }
    sendDealerInquiryEmail({
      email: dealer.email,
      dealerName: dealer.full_name,
      buyerFirstName: firstNameOf(buyer),
      carTitle: carTitleFor(vehicleId),
      preview: String(messageText || '').slice(0, 500),
      buyerPhone: buyerPhone || ''
    })
      .then(function () { console.log('Dealer inquiry email sent to ' + dealer.email + ' for vehicle ' + vehicleId); })
      .catch(function (err) { console.error('Dealer inquiry email failed:', err); });
  } catch (err) {
    console.error('notifyDealerOfInquiry failed:', err);
  }
}

function escapeHtmlForEmail(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function authMiddleware(req, res, next) {
  const header = req.headers.authorization || '';
  const parts = header.split(' ');
  if (parts[0] !== 'Bearer' || !parts[1]) {
    return res.status(401).json({ error: 'Missing token' });
  }
  try {
    req.auth = verifySiteToken(parts[1]);
    return next();
  } catch (_) {
    return res.status(401).json({ error: 'Invalid token' });
  }
}

app.post('/api/signup', function (req, res) {
  var fullName = String(req.body.fullName || '').trim();
  var email = normalizeEmail(req.body.email);
  var password = req.body.password;
  var confirmPassword = req.body.confirmPassword;

  if (!fullName || !email || !password) {
    return res.status(400).json({ error: 'Please fill all fields.' });
  }
  if (String(password).length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters.' });
  }
  if (password !== confirmPassword) {
    return res.status(400).json({ error: 'Passwords do not match.' });
  }

  var hash = bcrypt.hashSync(String(password), 10);
  var createdAt = new Date().toISOString();

  try {
    db.prepare(
      'INSERT INTO users (email, password_hash, full_name, created_at) VALUES (?, ?, ?, ?)'
    ).run(email, hash, fullName, createdAt);
  } catch (err) {
    if (err && String(err.message).toUpperCase().indexOf('UNIQUE') !== -1) {
      return res.status(409).json({ error: 'An account with this email already exists.' });
    }
    console.error(err);
    return res.status(500).json({ error: 'Could not create account.' });
  }

  var row = db.prepare('SELECT id, email, full_name FROM users WHERE email = ?').get(email);
  var token = signToken(row);
  return res.status(201).json({
    token: token,
    user: { id: row.id, email: row.email, fullName: row.full_name }
  });
});

const LOGIN_DUMMY_HASH = bcrypt.hashSync('carfox-login-timing-placeholder', 10);
app.post('/api/login', function (req, res) {
  var email = normalizeEmail(req.body.email);
  var password = req.body.password;

  if (!email || password == null || password === '') {
    return res.status(400).json({ error: 'Please enter email and password.' });
  }

  var row = db.prepare(
    'SELECT id, email, full_name, password_hash, role, email_verified FROM users WHERE email = ?'
  ).get(email);

  // The password is always checked (against a dummy hash for unknown emails) so response time doesn't reveal
  // whether an account exists. Admin accounts never sign in here and get exactly the same answer as a wrong
  // password: the public site reveals nothing about admin accounts or where they sign in.
  var passwordOk = bcrypt.compareSync(String(password), row ? row.password_hash : LOGIN_DUMMY_HASH);
  if (!row || !passwordOk || row.role === 'admin') {
    return res.status(401).json({ error: 'Invalid email or password.' });
  }

  if (!row.email_verified) {
    return res.status(403).json({ error: 'Please verify your email before logging in. Enter the 6-digit code we emailed you.' });
  }

  // Dealers need approved dealership; buyers and admins do not
  if (row.role === 'dealer') {
    var d = db.prepare('SELECT status FROM dealerships WHERE user_id = ?').get(row.id);
    if (!d || d.status !== 'approved') {
      if (d && d.status === 'rejected') {
        return res.status(403).json({ error: 'Your application was rejected' });
      }
      return res.status(403).json({ error: 'Your application is still under review' });
    }
  }

  var token = signToken(row);
  return res.json({
    token: token,
    user: {
      id: row.id,
      email: row.email,
      full_name: row.full_name,
      fullName: row.full_name,
      role: row.role
    }
  });
});

// ---- Admin sign-in (separate session; see signAdminToken) ----
// Failed attempts are limited to 5 per email and 5 per client IP in a sliding 15-minute window.
const ADMIN_LOGIN_WINDOW_MS = 15 * 60 * 1000;
const adminLoginFails = new Map();
function adminLoginFailCount(key) {
  const now = Date.now();
  const recent = (adminLoginFails.get(key) || []).filter(function (t) { return now - t < ADMIN_LOGIN_WINDOW_MS; });
  if (recent.length) adminLoginFails.set(key, recent); else adminLoginFails.delete(key);
  return recent.length;
}
function noteAdminLoginFail(key) {
  const list = adminLoginFails.get(key) || [];
  list.push(Date.now());
  adminLoginFails.set(key, list);
}

app.post('/api/admin/login', function (req, res) {
  const body = req.body || {};
  const email = normalizeEmail(body.email);
  const password = body.password;
  if (!email || password == null || password === '') {
    return res.status(400).json({ error: 'Please enter email and password.' });
  }
  const emailKey = 'email:' + email;
  const ipKey = 'ip:' + (req.ip || 'unknown');
  if (adminLoginFailCount(emailKey) >= 5 || adminLoginFailCount(ipKey) >= 5) {
    return res.status(429).json({ error: 'Too many sign-in attempts. Try again in 15 minutes.' });
  }
  const row = db.prepare('SELECT id, email, full_name, password_hash, role FROM users WHERE email = ?').get(email);
  // Always run bcrypt (dummy hash for unknown emails) and answer non-admin accounts exactly like a wrong
  // password, so this endpoint reveals nothing about which accounts exist.
  const passwordOk = bcrypt.compareSync(String(password), row && row.password_hash ? row.password_hash : LOGIN_DUMMY_HASH);
  if (!row || !row.password_hash || !passwordOk || row.role !== 'admin') {
    noteAdminLoginFail(emailKey);
    noteAdminLoginFail(ipKey);
    return res.status(401).json({ error: 'Invalid email or password.' });
  }
  adminLoginFails.delete(emailKey);
  return res.json({
    token: signAdminToken(row),
    expires_in: ADMIN_TOKEN_TTL_SECONDS,
    user: { id: row.id, email: row.email, full_name: row.full_name, role: 'admin' }
  });
});

app.get('/api/admin/me', requireAdmin, function (req, res) {
  return res.json({ user: { id: req.user.id, email: req.user.email, full_name: req.user.full_name, role: req.user.role } });
});

app.post('/api/auth/buyer-signup', function (req, res) {
  const body = req.body || {};
  const email = normalizeEmail(body.email);
  const password = String(body.password || '');
  const fullName = String(body.full_name || body.fullName || '').trim();
  const phone = body.phone != null ? String(body.phone).trim() : '';

  const emailOk = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email);
  if (!emailOk) return res.status(400).json({ error: 'A valid email is required.' });
  if (!password || password.length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  }
  if (!fullName) return res.status(400).json({ error: 'Full name is required.' });

  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (existing) {
    return res.status(409).json({ error: 'An account with this email already exists.' });
  }

  const passwordHash = bcrypt.hashSync(password, 10);
  const createdAt = new Date().toISOString();

  try {
    db.prepare(
      `INSERT INTO users (
        email, password_hash, full_name, role, email_verified, phone, auth_provider, created_at
      ) VALUES (?, ?, ?, 'buyer', 0, ?, 'email', ?)`
    ).run(email, passwordHash, fullName, phone || null, createdAt);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Could not create account.' });
  }

  const row = db
    .prepare('SELECT id, email, full_name, role FROM users WHERE email = ?')
    .get(email);

  // Send verification email (non-blocking — don't fail signup if email fails)
  sendVerificationEmail(row).catch(err => console.error('Failed to send verification email:', err));

  const token = signToken(row);
  return res.status(201).json({
    token: token,
    user: { id: row.id, email: row.email, full_name: row.full_name, role: row.role }
  });
});

app.get('/api/me', authMiddleware, function (req, res) {
  var row = db.prepare('SELECT id, email, full_name FROM users WHERE id = ?').get(req.auth.sub);
  if (!row) {
    return res.status(404).json({ error: 'User not found.' });
  }
  return res.json({ user: { id: row.id, email: row.email, fullName: row.full_name } });
});

// Update the signed-in user's name and/or phone. Email is read-only here (changing it needs re-verification).
// Body: { fullName | full_name, phone } — send only what changes; phone '' clears it.
app.patch('/api/me', authMiddleware, function (req, res) {
  var body = req.body || {};
  var sets = [];
  var params = [];
  if ('fullName' in body || 'full_name' in body) {
    var fullName = String(body.fullName != null ? body.fullName : body.full_name || '').trim();
    if (!fullName) return res.status(400).json({ error: 'Name is required.' });
    if (fullName.length > 100) return res.status(400).json({ error: 'Name is too long (max 100 characters).' });
    sets.push('full_name = ?'); params.push(fullName);
  }
  if ('phone' in body) {
    var phone = String(body.phone == null ? '' : body.phone).trim();
    if (phone && !/^\+?[0-9][0-9\s-]{6,19}$/.test(phone)) return res.status(400).json({ error: 'Enter a valid phone number (digits, spaces or dashes, optional +).' });
    sets.push('phone = ?'); params.push(phone || null);
  }
  if (!sets.length) return res.status(400).json({ error: 'Nothing to update.' });
  params.push(req.auth.sub);
  db.prepare('UPDATE users SET ' + sets.join(', ') + ' WHERE id = ?').run(...params);
  var row = db.prepare('SELECT id, email, full_name, phone FROM users WHERE id = ?').get(req.auth.sub);
  if (!row) return res.status(404).json({ error: 'User not found.' });
  return res.json({ user: { id: row.id, email: row.email, fullName: row.full_name, full_name: row.full_name, phone: row.phone || null } });
});

// Same rules the signup form shows: 8+ characters, a number, an uppercase letter, a lowercase letter, a symbol.
function passwordRuleError(pw) {
  pw = String(pw || '');
  if (pw.length < 8) return 'Password must be at least 8 characters.';
  if (!/[0-9]/.test(pw)) return 'Password needs at least one number.';
  if (!/[A-Z]/.test(pw)) return 'Password needs at least one uppercase letter.';
  if (!/[a-z]/.test(pw)) return 'Password needs at least one lowercase letter.';
  if (!/[^A-Za-z0-9]/.test(pw)) return 'Password needs at least one special character.';
  return null;
}

// Wrong current-password attempts per user: 5 per 15 minutes, then a cool-down.
const passwordChangeFailures = new Map();
const PASSWORD_CHANGE_WINDOW_MS = 15 * 60 * 1000;

// Change password: verifies the current password first.
app.post('/api/me/password', authMiddleware, function (req, res) {
  var body = req.body || {};
  var current = String(body.current_password || '');
  var next = String(body.new_password || '');
  var userId = Number(req.auth.sub);
  var now = Date.now();
  var fails = (passwordChangeFailures.get(userId) || []).filter(function (t) { return now - t < PASSWORD_CHANGE_WINDOW_MS; });
  if (fails.length >= 5) return res.status(429).json({ error: 'Too many wrong attempts. Try again in 15 minutes, or use Forgot password.' });
  if (!current) return res.status(400).json({ error: 'Enter your current password.' });
  var ruleErr = passwordRuleError(next);
  if (ruleErr) return res.status(400).json({ error: ruleErr });
  var row = db.prepare('SELECT id, password_hash FROM users WHERE id = ?').get(userId);
  if (!row) return res.status(404).json({ error: 'User not found.' });
  if (!row.password_hash || !bcrypt.compareSync(current, row.password_hash)) {
    fails.push(now);
    passwordChangeFailures.set(userId, fails);
    return res.status(400).json({ error: 'Your current password is not correct.', code: 'WRONG_PASSWORD' });
  }
  if (bcrypt.compareSync(next, row.password_hash)) return res.status(400).json({ error: 'Choose a password different from your current one.' });
  db.prepare('UPDATE users SET password_hash = ?, password_changed_at = ? WHERE id = ?').run(bcrypt.hashSync(next, 10), Math.floor(now / 1000), userId);
  db.prepare('UPDATE password_reset_tokens SET used = 1 WHERE user_id = ?').run(userId);
  passwordChangeFailures.delete(userId);
  return res.json({ success: true });
});

// Admin change password (admin session only). Same rules and the same wrong-current-password limiter as
// /api/me/password. Every other admin session for this account is revoked (password_changed_at); the caller
// gets a fresh admin token so this tab stays signed in.
app.patch('/api/admin/password', requireAdmin, function (req, res) {
  var body = req.body || {};
  var current = String(body.current_password || '');
  var next = String(body.new_password || '');
  var userId = Number(req.user.id);
  var now = Date.now();
  var fails = (passwordChangeFailures.get(userId) || []).filter(function (t) { return now - t < PASSWORD_CHANGE_WINDOW_MS; });
  if (fails.length >= 5) return res.status(429).json({ error: 'Too many wrong attempts. Try again in 15 minutes.' });
  if (!current) return res.status(400).json({ error: 'Enter your current password.' });
  var ruleErr = passwordRuleError(next);
  if (ruleErr) return res.status(400).json({ error: ruleErr });
  var row = db.prepare('SELECT id, email, full_name, password_hash FROM users WHERE id = ?').get(userId);
  if (!row) return res.status(404).json({ error: 'User not found.' });
  if (!row.password_hash || !bcrypt.compareSync(current, row.password_hash)) {
    fails.push(now);
    passwordChangeFailures.set(userId, fails);
    return res.status(400).json({ error: 'Your current password is not correct.', code: 'WRONG_PASSWORD' });
  }
  if (bcrypt.compareSync(next, row.password_hash)) return res.status(400).json({ error: 'Choose a password different from your current one.' });
  db.prepare('UPDATE users SET password_hash = ?, password_changed_at = ? WHERE id = ?').run(bcrypt.hashSync(next, 10), Math.floor(now / 1000), userId);
  db.prepare('UPDATE password_reset_tokens SET used = 1 WHERE user_id = ?').run(userId);
  passwordChangeFailures.delete(userId);
  return res.json({
    success: true,
    token: signAdminToken(row),
    expires_in: ADMIN_TOKEN_TTL_SECONDS,
    user: { id: row.id, email: row.email, full_name: row.full_name, role: 'admin' }
  });
});

// Email preferences for the signed-in user (keys depend on role).
function notificationPrefsFor(row) {
  if (row.role === 'dealer') return { messages: !!Number(row.notify_messages), inquiries: !!Number(row.notify_inquiries) };
  return { messages: !!Number(row.notify_messages), saved_cars: !!Number(row.notify_saved_cars) };
}
app.get('/api/me/notifications', authMiddleware, function (req, res) {
  var row = db.prepare('SELECT role, COALESCE(notify_messages, 1) AS notify_messages, COALESCE(notify_inquiries, 1) AS notify_inquiries, COALESCE(notify_saved_cars, 1) AS notify_saved_cars FROM users WHERE id = ?').get(req.auth.sub);
  if (!row) return res.status(404).json({ error: 'User not found.' });
  res.set('Cache-Control', 'no-store');
  return res.json({ notifications: notificationPrefsFor(row) });
});
app.patch('/api/me/notifications', authMiddleware, function (req, res) {
  var body = req.body || {};
  var cols = { messages: 'notify_messages', inquiries: 'notify_inquiries', saved_cars: 'notify_saved_cars' };
  var sets = [];
  var params = [];
  Object.keys(cols).forEach(function (k) {
    if (k in body) { sets.push(cols[k] + ' = ?'); params.push(body[k] ? 1 : 0); }
  });
  if (!sets.length) return res.status(400).json({ error: 'Nothing to update.' });
  params.push(req.auth.sub);
  db.prepare('UPDATE users SET ' + sets.join(', ') + ' WHERE id = ?').run(...params);
  var row = db.prepare('SELECT role, COALESCE(notify_messages, 1) AS notify_messages, COALESCE(notify_inquiries, 1) AS notify_inquiries, COALESCE(notify_saved_cars, 1) AS notify_saved_cars FROM users WHERE id = ?').get(req.auth.sub);
  return res.json({ notifications: notificationPrefsFor(row) });
});

// Buyer: permanently delete the account. Removes saved cars, conversations (messages + attachment files),
// reset/verification tokens, the avatar and the user row; inquiries the buyer sent are kept for the dealer
// but stripped of name, email, phone and text. Views and engagement stats hold no user data and stay.
// Body: { confirm: 'DELETE' }. No transaction (Turso): child rows first, the user row last.
app.delete('/api/me', authMiddleware, async function (req, res) {
  var body = req.body || {};
  if (String(body.confirm || '') !== 'DELETE') return res.status(400).json({ error: 'Type DELETE to confirm.' });
  var user = db.prepare('SELECT id, email, role, avatar_url FROM users WHERE id = ?').get(req.auth.sub);
  if (!user) return res.status(404).json({ error: 'User not found.' });
  if (user.role !== 'buyer') return res.status(403).json({ error: 'Only buyer accounts can be deleted here. Dealers: contact CarFox support.' });
  try {
    var convIds = db.prepare('SELECT id FROM conversations WHERE buyer_id = ?').all(user.id).map(function (r) { return r.id; });
    var files = [];
    convIds.forEach(function (cid) {
      db.prepare('SELECT a.url, a.thumbnail_url FROM message_attachments a JOIN messages m ON m.id = a.message_id WHERE m.conversation_id = ?').all(cid)
        .forEach(function (a) { if (a.url) files.push(a.url); if (a.thumbnail_url) files.push(a.thumbnail_url); });
      db.prepare('DELETE FROM message_attachments WHERE message_id IN (SELECT id FROM messages WHERE conversation_id = ?)').run(cid);
      db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(cid);
    });
    db.prepare('DELETE FROM conversations WHERE buyer_id = ?').run(user.id);
    db.prepare('DELETE FROM saved_cars WHERE buyer_id = ?').run(user.id);
    db.prepare('UPDATE listing_reports SET reporter_user_id = NULL, reporter_email = NULL, reporter_ip = NULL WHERE reporter_user_id = ?').run(user.id);
    db.prepare('DELETE FROM history_waitlist WHERE user_id = ? OR email = ?').run(user.id, normalizeEmail(user.email));
    db.prepare("UPDATE inquiries SET buyer_name = 'Deleted user', buyer_email = '', buyer_phone = '', message = '(Removed: the buyer deleted their CarFox account.)' WHERE LOWER(buyer_email) = ?")
      .run(String(user.email || '').toLowerCase());
    db.prepare('DELETE FROM password_reset_tokens WHERE user_id = ?').run(user.id);
    db.prepare('DELETE FROM email_verification_tokens WHERE user_id = ?').run(user.id);
    db.prepare('DELETE FROM users WHERE id = ?').run(user.id);
    passwordChangeFailures.delete(user.id);
    if (user.avatar_url) files.push(user.avatar_url);
    var removed = 0;
    if (r2Configured()) {
      for (var i = 0; i < files.length; i++) {
        var key = publicUrlToKey(files[i]);
        if (!key) continue;
        try { await r2.send(new DeleteObjectCommand({ Bucket: r2Bucket, Key: key })); removed++; }
        catch (e) { console.error('R2 delete failed for', key, e && e.message); }
      }
    }
    console.log('Buyer account deleted: user ' + user.id + ' (' + convIds.length + ' conversations, ' + removed + '/' + files.length + ' files removed from storage)');
    return res.json({ deleted: true });
  } catch (err) {
    console.error('Account delete failed for user ' + user.id, err);
    return res.status(500).json({ error: 'Could not delete the account. Please try again.' });
  }
});

// Dealer signup: creates a user (dealer role) and associated dealership in a single transaction
// Dealer accounts are created by the CarFox team (POST /api/admin/dealers); public dealer signup is closed.
app.post('/api/auth/dealer-signup', function (req, res) {
  return res.status(410).json({ error: 'Dealer accounts are created by the CarFox team. Visit /dealer/signup.html to get in touch.' });
});

// ---- Dealer invites (single-use set-password links) ----
const DEALER_INVITE_TTL_MS = 48 * 60 * 60 * 1000;
const DEALER_INVITE_MESSAGES = {
  invalid: 'This invite link is not valid. Check that you opened the whole link from the email.',
  used: 'This invite has already been used. Sign in with your email and password.',
  replaced: 'A newer invite was sent for this account. Use the link in the most recent email.',
  expired: 'This invite link has expired. Ask the CarFox team to send you a new one.'
};
function hashInviteToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}
// Revokes any open invite for the user and creates a new one. Returns the raw token (only ever emailed).
function createDealerInvite(userId, adminId) {
  const now = new Date();
  db.prepare('UPDATE dealer_invites SET revoked_at = ? WHERE user_id = ? AND used_at IS NULL AND revoked_at IS NULL').run(now.toISOString(), userId);
  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = new Date(now.getTime() + DEALER_INVITE_TTL_MS).toISOString();
  const info = db
    .prepare('INSERT INTO dealer_invites (user_id, token_hash, created_at, expires_at, created_by) VALUES (?, ?, ?, ?, ?)')
    .run(userId, hashInviteToken(token), now.toISOString(), expiresAt, adminId || null);
  return { id: Number(info.lastInsertRowid), token: token, expiresAt: expiresAt };
}
async function sendDealerInviteEmail(opts) {
  const result = await resend.emails.send({
    from: 'CarFox <noreply@mawtiq.online>',
    to: opts.email,
    subject: "You've been invited to CarFox as a dealer",
    html: emailShell(
      "You've been invited to CarFox as a dealer",
      '<p>Hi ' + escapeHtmlForEmail(opts.name || 'there') + ',</p>' +
      '<p>The CarFox team has set up a dealer account for <strong>' + escapeHtmlForEmail(opts.businessName || 'your dealership') + '</strong>. ' +
      'CarFox is the marketplace for verified dealers in Egypt: list your cars, get buyer messages and WhatsApp leads, and track your inventory from your dashboard.</p>' +
      '<p>Choose your password to activate the account:</p>' +
      '<p><a href="' + escapeHtmlForEmail(opts.link) + '" style="display:inline-block;background:#1d4ed8;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:bold">Set my password</a></p>' +
      '<p style="color:#999;font-size:13px">Or copy this link into your browser: ' + escapeHtmlForEmail(opts.link) + '</p>' +
      '<p style="color:#999;font-size:13px">The link works once and expires in 48 hours. If it expires, ask the CarFox team to send a new one. If you were not expecting this email, you can ignore it.</p>'
    )
  });
  // The Resend SDK resolves with { data: null, error } on API failures instead of throwing.
  if (!result || result.error || !result.data) {
    throw new Error((result && result.error && (result.error.message || result.error.name)) || 'Email send failed');
  }
  return result.data;
}
// Creates a fresh invite for the dealer user and emails it. Never throws: { sent, error, expires_at }.
async function issueDealerInvite(req, userRow, businessName, adminId) {
  const base = invitationBaseUrl(req);
  const invite = createDealerInvite(userRow.id, adminId);
  if (!base) {
    db.prepare("UPDATE dealer_invites SET email_status = 'failed', email_error = ? WHERE id = ?").run('APP_URL is not configured', invite.id);
    return { sent: false, error: 'APP_URL is not configured, so no invite link could be built.', expires_at: invite.expiresAt };
  }
  const link = base + '/dealer/set-password.html#token=' + invite.token;
  if (!IS_PRODUCTION) console.log('[dev only] Dealer invite link for ' + userRow.email + ': ' + link);
  try {
    await sendDealerInviteEmail({ email: userRow.email, name: userRow.full_name, businessName: businessName, link: link });
    db.prepare("UPDATE dealer_invites SET email_status = 'sent', email_error = NULL WHERE id = ?").run(invite.id);
    return { sent: true, error: null, expires_at: invite.expiresAt };
  } catch (err) {
    const msg = String((err && err.message) || 'Email send failed').slice(0, 300);
    console.error('Dealer invite email failed for user ' + userRow.id + ':', msg);
    db.prepare("UPDATE dealer_invites SET email_status = 'failed', email_error = ? WHERE id = ?").run(msg, invite.id);
    return { sent: false, error: msg, expires_at: invite.expiresAt };
  }
}
function lookupDealerInvite(token) {
  token = String(token || '');
  if (!token || token.length > 200) return { code: 'invalid' };
  const row = db
    .prepare(
      'SELECT i.id, i.user_id, i.expires_at, i.used_at, i.revoked_at, u.email, u.full_name, u.role, u.invite_pending, d.business_name' +
      ' FROM dealer_invites i JOIN users u ON u.id = i.user_id LEFT JOIN dealerships d ON d.user_id = u.id WHERE i.token_hash = ?'
    )
    .get(hashInviteToken(token));
  if (!row || row.role !== 'dealer') return { code: 'invalid' };
  if (row.used_at || !Number(row.invite_pending)) return { code: 'used' };
  if (row.revoked_at) return { code: 'replaced' };
  if (new Date(row.expires_at).getTime() < Date.now()) return { code: 'expired' };
  return { code: 'ok', row: row };
}
// Light limit on invite-link checks / accepts per client IP (tokens are 256-bit, this only stops hammering).
const dealerInviteHits = new Map();
function dealerInviteRateLimited(req) {
  const ip = req.ip || 'unknown';
  const now = Date.now();
  const recent = (dealerInviteHits.get(ip) || []).filter(function (t) { return now - t < 15 * 60 * 1000; });
  recent.push(now);
  dealerInviteHits.set(ip, recent);
  return recent.length > 40;
}
function inviteFailure(res, code) {
  return res.status(code === 'invalid' ? 400 : 410).json({ error: DEALER_INVITE_MESSAGES[code] || DEALER_INVITE_MESSAGES.invalid, code: code });
}

// Set-password page: is this link still good? (token in the body, never in a URL the server logs)
app.post('/api/auth/dealer-invite/check', function (req, res) {
  if (dealerInviteRateLimited(req)) return res.status(429).json({ error: 'Too many attempts. Please wait a few minutes.' });
  const found = lookupDealerInvite(req.body && req.body.token);
  if (found.code !== 'ok') return inviteFailure(res, found.code);
  res.set('Cache-Control', 'no-store');
  return res.json({ email: found.row.email, full_name: found.row.full_name, business_name: found.row.business_name, expires_at: found.row.expires_at });
});

// Set-password page: choose the password, activate the account and sign in.
app.post('/api/auth/dealer-invite/accept', function (req, res) {
  if (dealerInviteRateLimited(req)) return res.status(429).json({ error: 'Too many attempts. Please wait a few minutes.' });
  const body = req.body || {};
  const found = lookupDealerInvite(body.token);
  if (found.code !== 'ok') return inviteFailure(res, found.code);
  const password = String(body.password || '');
  const ruleError = passwordRuleError(password);
  if (ruleError) return res.status(400).json({ error: ruleError });
  if (body.confirm_password != null && String(body.confirm_password) !== password) {
    return res.status(400).json({ error: 'Passwords do not match.' });
  }
  const now = new Date();
  // Claim the invite first so a double submit can only succeed once.
  const claimed = db
    .prepare('UPDATE dealer_invites SET used_at = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL')
    .run(now.toISOString(), found.row.id);
  if (!claimed.changes) return inviteFailure(res, 'used');
  db.prepare('UPDATE users SET password_hash = ?, password_changed_at = ?, email_verified = 1, invite_pending = 0 WHERE id = ?')
    .run(bcrypt.hashSync(password, 10), Math.floor(now.getTime() / 1000), found.row.user_id);
  db.prepare('UPDATE dealer_invites SET revoked_at = ? WHERE user_id = ? AND used_at IS NULL AND revoked_at IS NULL').run(now.toISOString(), found.row.user_id);
  const user = db.prepare('SELECT id, email, full_name, role FROM users WHERE id = ?').get(found.row.user_id);
  return res.json({
    token: signToken(user),
    user: { id: user.id, email: user.email, full_name: user.full_name, fullName: user.full_name, role: user.role }
  });
});

app.get('/api/auth/verify-email', function (req, res) {
  const token = String(req.query.token || '').trim();
  if (!token) return res.status(400).json({ error: 'Missing token' });

  const record = db.prepare(
    'SELECT * FROM email_verification_tokens WHERE token = ? AND used = 0'
  ).get(token);

  if (!record) return res.status(400).json({ error: 'Invalid or already used link.' });
  if (new Date(record.expires_at) < new Date()) {
    return res.status(400).json({ error: 'This link has expired. Please request a new one.' });
  }

  db.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(record.user_id);
  db.prepare('UPDATE email_verification_tokens SET used = 1 WHERE id = ?').run(record.id);

  const user = db.prepare('SELECT id, email, full_name, role FROM users WHERE id = ?').get(record.user_id);
  const jwtToken = signToken(user);
  return res.json({ success: true, token: jwtToken, role: user.role });
});

app.post('/api/auth/resend-verification', function (req, res) {
  const email = normalizeEmail(req.body.email);
  if (!email) return res.status(400).json({ error: 'Email required' });

  const user = db.prepare('SELECT id, email, full_name, email_verified FROM users WHERE email = ?').get(email);
  if (!user) return res.status(200).json({ message: 'If that email exists, a code was sent.' }); // don't leak
  if (user.email_verified) return res.status(200).json({ message: 'Email already verified.' });

  sendVerificationEmail(user).catch(err => console.error(err));
  return res.status(200).json({ message: 'Verification email sent.' });
});

app.post('/api/auth/verify-otp', function (req, res) {
  const email = normalizeEmail(req.body.email);
  const code = String(req.body.code || '').trim();
  if (!email || !code) return res.status(400).json({ error: 'Email and code are required.' });

  const user = db.prepare('SELECT id, email, full_name, role FROM users WHERE email = ?').get(email);
  // Admin accounts never get a site session (not even from a verification code).
  if (!user || user.role === 'admin') return res.status(400).json({ error: 'Invalid code.' });

  const record = db.prepare(
    'SELECT * FROM email_verification_tokens WHERE user_id = ? AND token = ? AND used = 0 ORDER BY id DESC LIMIT 1'
  ).get(user.id, code);

  if (!record) return res.status(400).json({ error: 'Invalid or expired code.' });
  if (new Date(record.expires_at) < new Date()) return res.status(400).json({ error: 'Code has expired. Please request a new one.' });

  db.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(user.id);
  db.prepare('UPDATE email_verification_tokens SET used = 1 WHERE id = ?').run(record.id);

  const token = signToken(user);
  return res.json({
    success: true,
    token,
    role: user.role,
    user: { id: user.id, email: user.email, full_name: user.full_name, role: user.role }
  });
});

// Forgot password: always answers the same way so email addresses cannot be enumerated.
const forgotPasswordAttempts = new Map(); // email -> [timestamps]
app.post('/api/auth/forgot-password', function (req, res) {
  const email = normalizeEmail(req.body && req.body.email);
  if (!email) return res.status(400).json({ error: 'Email is required.' });
  const generic = { message: 'If an account exists for that email, a reset code has been sent.' };

  // Light rate limit: 3 codes per email per 15 minutes (still answers generically).
  const now = Date.now();
  const recent = (forgotPasswordAttempts.get(email) || []).filter(function (t) { return now - t < 15 * 60 * 1000; });
  if (recent.length >= 3) return res.json(generic);
  recent.push(now);
  forgotPasswordAttempts.set(email, recent);

  const user = db.prepare('SELECT id, email, full_name FROM users WHERE email = ?').get(email);
  if (!user) return res.json(generic);

  const code = Math.floor(100000 + Math.random() * 900000).toString();
  const expiresAt = new Date(now + 15 * 60 * 1000).toISOString();
  db.prepare('UPDATE password_reset_tokens SET used = 1 WHERE user_id = ? AND used = 0').run(user.id);
  db.prepare('INSERT INTO password_reset_tokens (user_id, token, expires_at, created_at) VALUES (?, ?, ?, ?)')
    .run(user.id, code, expiresAt, new Date(now).toISOString());
  sendPasswordResetEmail(user, code).catch(function (err) { console.error('Failed to send password reset email:', err); });
  return res.json(generic);
});

app.post('/api/auth/reset-password', function (req, res) {
  const email = normalizeEmail(req.body && req.body.email);
  const code = String((req.body && req.body.code) || '').trim();
  const password = String((req.body && req.body.password) || '');
  if (!email || !code) return res.status(400).json({ error: 'Email and code are required.' });
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });

  const user = db.prepare('SELECT id, email FROM users WHERE email = ?').get(email);
  if (!user) return res.status(400).json({ error: 'Invalid or expired code.' });
  const record = db
    .prepare('SELECT id, expires_at FROM password_reset_tokens WHERE user_id = ? AND token = ? AND used = 0 ORDER BY id DESC LIMIT 1')
    .get(user.id, code);
  if (!record) return res.status(400).json({ error: 'Invalid or expired code.' });
  if (new Date(record.expires_at) < new Date()) return res.status(400).json({ error: 'Invalid or expired code.' });

  db.prepare('UPDATE users SET password_hash = ?, password_changed_at = ? WHERE id = ?').run(bcrypt.hashSync(password, 10), Math.floor(Date.now() / 1000), user.id);
  db.prepare('UPDATE password_reset_tokens SET used = 1 WHERE user_id = ?').run(user.id);
  // A dealer who resets instead of using the invite link is activated the same way (the code proves the email).
  if (db.prepare('SELECT invite_pending FROM users WHERE id = ?').get(user.id).invite_pending) {
    db.prepare('UPDATE users SET invite_pending = 0, email_verified = 1 WHERE id = ?').run(user.id);
    db.prepare('UPDATE dealer_invites SET revoked_at = ? WHERE user_id = ? AND used_at IS NULL AND revoked_at IS NULL').run(new Date().toISOString(), user.id);
  }
  return res.json({ success: true });
});

// Admin: list dealer applications (pending by default)
app.get('/api/admin/applications', requireAdmin, function (req, res) {
  var status = String(req.query.status || 'pending').toLowerCase();
  var allowed = { pending: true, approved: true, rejected: true, suspended: true, all: true };
  if (!allowed[status]) status = 'pending';

  var baseSql = `
    SELECT
      d.id AS dealership_id,
      d.business_name,
      d.license_number,
      d.phone,
      d.address, d.city, d.state, d.zip,
      d.status,
      d.approved_at,
      d.approved_by,
      d.rejection_reason,
      d.created_at,
      d.plan AS plan,
      d.listing_limit,
      d.suspended,
      d.suspension_reason,
      d.suspended_at,
      u.id AS user_id,
      u.email,
      u.full_name,
      u.created_at AS user_created_at
    FROM dealerships d
    JOIN users u ON u.id = d.user_id
  `;
  var rows;
  if (status === 'all') {
    rows = db.prepare(baseSql + ' ORDER BY d.created_at DESC').all();
  } else if (status === 'suspended') {
    rows = db.prepare(baseSql + ' WHERE COALESCE(d.suspended, 0) = 1 ORDER BY d.suspended_at DESC').all();
  } else {
    rows = db
      .prepare(baseSql + ' WHERE d.status = ? ORDER BY d.created_at DESC')
      .all(status);
  }

  var applications = rows.map(function (r) {
    return {
      dealership_id: r.dealership_id,
      business_name: r.business_name,
      license_number: r.license_number,
      phone: r.phone,
      address: r.address,
      city: r.city,
      state: r.state,
      zip: r.zip,
      status: r.status,
      approved_at: r.approved_at,
      rejection_reason: r.rejection_reason,
      plan: r.plan || 'basic',
      listing_limit: r.listing_limit != null ? r.listing_limit : DEALER_PLANS.basic.listing_limit,
      suspended: !!r.suspended,
      suspension_reason: r.suspension_reason || null,
      suspended_at: r.suspended_at || null,
      created_at: r.created_at,
      user_created_at: r.user_created_at,
      user: {
        id: r.user_id,
        email: r.email,
        full_name: r.full_name
      }
    };
  });

  return res.json({ applications: applications });
});

// Admin: approve application
app.patch('/api/admin/applications/:id/approve', requireAdmin, function (req, res) {
  var id = Number(req.params.id);
  var row = db.prepare('SELECT id, status FROM dealerships WHERE id = ?').get(id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  if (row.status !== 'pending') {
    return res.status(400).json({ error: 'Only pending applications can be approved' });
  }
  db.prepare("UPDATE dealerships SET status='approved', approved_at = ?, approved_by = ? , rejection_reason = NULL WHERE id = ?")
    .run(new Date().toISOString(), req.user.id, id);
  var updated = db.prepare('SELECT * FROM dealerships WHERE id = ?').get(id);
  sendDealerDecisionEmail(id, 'approved', null).catch(function (err) {
    console.error('Failed to send approval email:', err);
  });
  return res.json({ dealership: updated });
});

// Admin: reject application
app.patch('/api/admin/applications/:id/reject', requireAdmin, function (req, res) {
  var id = Number(req.params.id);
  var body = req.body || {};
  var reason = body.reason ? String(body.reason).trim() : null;
  var row = db.prepare('SELECT id, status FROM dealerships WHERE id = ?').get(id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  if (row.status !== 'pending') {
    return res.status(400).json({ error: 'Only pending applications can be rejected' });
  }
  db.prepare("UPDATE dealerships SET status='rejected', rejection_reason = ? WHERE id = ?").run(reason, id);
  var updated = db.prepare('SELECT * FROM dealerships WHERE id = ?').get(id);
  sendDealerDecisionEmail(id, 'rejected', reason).catch(function (err) {
    console.error('Failed to send rejection email:', err);
  });
  return res.json({ dealership: updated });
});

// Admin: suspend / unsuspend a dealership. Only the flag changes; listings keep their status
// and reappear untouched when the dealer is unsuspended.
function setDealershipSuspended(req, res, suspended) {
  var id = Number(req.params.id);
  var reason = req.body && req.body.reason ? String(req.body.reason).trim().slice(0, 500) : null;
  var row = db
    .prepare('SELECT d.id, d.business_name, d.suspended, u.email, u.full_name FROM dealerships d JOIN users u ON u.id = d.user_id WHERE d.id = ?')
    .get(id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  if (suspended) {
    db.prepare('UPDATE dealerships SET suspended = 1, suspension_reason = ?, suspended_at = ? WHERE id = ?')
      .run(reason, new Date().toISOString(), id);
  } else {
    db.prepare('UPDATE dealerships SET suspended = 0, suspension_reason = NULL, suspended_at = NULL WHERE id = ?').run(id);
  }
  sendSuspensionEmail({ kind: 'dealer', email: row.email, name: row.full_name, businessName: row.business_name, suspended: suspended, reason: reason })
    .catch(function (err) { console.error('Failed to send suspension email:', err); });
  var updated = db
    .prepare('SELECT id, business_name, status, suspended, suspension_reason, suspended_at FROM dealerships WHERE id = ?')
    .get(id);
  updated.suspended = !!updated.suspended;
  return res.json({ dealership: updated });
}
app.patch('/api/admin/dealerships/:id/suspend', requireAdmin, function (req, res) {
  return setDealershipSuspended(req, res, true);
});
app.patch('/api/admin/dealerships/:id/unsuspend', requireAdmin, function (req, res) {
  return setDealershipSuspended(req, res, false);
});

// Admin: find buyers (by email) or list suspended buyers
// Integer-safe pagination params: a REAL bound to LIMIT/OFFSET makes SQLite throw "datatype mismatch".
function pageParams(query, defaultLimit, maxLimit) {
  var limit = Math.floor(Number(query.limit));
  if (!Number.isFinite(limit) || limit < 1) limit = defaultLimit;
  if (limit > maxLimit) limit = maxLimit;
  var page = Math.floor(Number(query.page));
  if (!Number.isFinite(page) || page < 1) page = 1;
  if (page > 1000000) page = 1000000;
  return { limit: limit, page: page };
}

// Admin: paginated user directory (buyers, dealers, admins) with search and role/suspended tabs.
app.get('/api/admin/users', requireAdmin, function (req, res) {
  var role = String(req.query.role || '').toLowerCase();
  // Legacy params from the old Dealers-page buyer search.
  if (!role && String(req.query.suspended || '') === '1') role = 'suspended';
  var q = String(req.query.q || req.query.email || '').trim().toLowerCase();
  var allowed = { all: true, buyer: true, dealer: true, admin: true, suspended: true };
  if (!allowed[role]) role = 'all';
  var paging = pageParams(req.query, 25, 100);
  var limit = paging.limit;
  var page = paging.page;

  var where = ' WHERE 1 = 1';
  var params = [];
  if (role === 'suspended') where += ' AND (COALESCE(u.suspended, 0) = 1 OR COALESCE(d.suspended, 0) = 1)';
  else if (role !== 'all') { where += ' AND u.role = ?'; params.push(role); }
  if (q) {
    var like = '%' + q.replace(/[%_\\]/g, function (ch) { return '\\' + ch; }) + '%';
    where += " AND (LOWER(u.email) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(u.full_name, '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(d.business_name, '')) LIKE ? ESCAPE '\\')";
    params.push(like, like, like);
  }
  var from = ' FROM users u LEFT JOIN dealerships d ON d.user_id = u.id';
  var countStmt = db.prepare('SELECT COUNT(*) AS n' + from + where);
  var total = countStmt.get.apply(countStmt, params).n;
  var listStmt = db.prepare(
    'SELECT u.id, u.email, u.full_name, u.role, COALESCE(u.email_verified, 0) AS email_verified, u.auth_provider,' +
    ' COALESCE(u.suspended, 0) AS suspended, u.suspension_reason, u.suspended_at, u.created_at,' +
    ' d.id AS dealership_id, d.business_name, d.status AS dealership_status, COALESCE(d.suspended, 0) AS dealership_suspended,' +
    ' (SELECT COUNT(*) FROM saved_cars s WHERE s.buyer_id = u.id) AS saved_cars_count,' +
    ' (SELECT COUNT(*) FROM conversations c WHERE c.buyer_id = u.id) AS conversations_count' +
    from + where + ' ORDER BY datetime(u.created_at) DESC, u.id DESC LIMIT ? OFFSET ?'
  );
  var rows = listStmt.all.apply(listStmt, params.concat([limit, (page - 1) * limit]));

  var counts = { all: 0, buyer: 0, dealer: 0, admin: 0, suspended: 0 };
  db.prepare('SELECT role, COUNT(*) AS n FROM users GROUP BY role').all().forEach(function (r) {
    counts[r.role] = Number(r.n); counts.all += Number(r.n);
  });
  counts.suspended = db.prepare('SELECT COUNT(*) AS n FROM users u LEFT JOIN dealerships d ON d.user_id = u.id WHERE COALESCE(u.suspended, 0) = 1 OR COALESCE(d.suspended, 0) = 1').get().n;

  res.set('Cache-Control', 'no-store');
  return res.json({
    users: rows.map(function (u) {
      return {
        id: u.id,
        email: u.email,
        full_name: u.full_name,
        role: u.role,
        email_verified: !!Number(u.email_verified),
        auth_provider: u.auth_provider || 'email',
        created_at: u.created_at,
        suspended: !!Number(u.suspended) || (u.role === 'dealer' && !!Number(u.dealership_suspended)),
        suspension_reason: u.suspension_reason || null,
        suspended_at: u.suspended_at || null,
        saved_cars_count: u.role === 'buyer' ? Number(u.saved_cars_count) || 0 : null,
        conversations_count: u.role === 'buyer' ? Number(u.conversations_count) || 0 : null,
        dealership: u.dealership_id
          ? { id: u.dealership_id, business_name: u.business_name, status: u.dealership_status, suspended: !!Number(u.dealership_suspended) }
          : null
      };
    }),
    total: total, page: page, limit: limit, pages: Math.max(1, Math.ceil(total / limit)),
    counts: counts
  });
});

// Admin: manually mark an email as verified (support cases where the code never arrives).
app.post('/api/admin/users/:id/verify', requireAdmin, function (req, res) {
  var id = Number(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid user id' });
  var user = db.prepare('SELECT id, email, full_name, role, COALESCE(email_verified, 0) AS email_verified FROM users WHERE id = ?').get(id);
  if (!user) return res.status(404).json({ error: 'Not found' });
  var already = !!Number(user.email_verified);
  if (!already) {
    db.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(id);
    db.prepare('UPDATE email_verification_tokens SET used = 1 WHERE user_id = ? AND used = 0').run(id);
    console.log('Admin', req.user.email, 'manually verified user', id, user.email);
  }
  return res.json({ user: { id: user.id, email: user.email, full_name: user.full_name, role: user.role, email_verified: true }, already_verified: already });
});

// ---- Invitations -------------------------------------------------------------
var INVITE_DAILY_LIMIT = 50;
var INVITE_MAX_PER_REQUEST = 50;

function inviteWindowStart() {
  return new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
}
function invitesSentInWindow() {
  return db.prepare("SELECT COUNT(*) AS n FROM invitations WHERE datetime(invited_at) >= datetime(?) AND status != 'failed'").get(inviteWindowStart()).n;
}
// Mark invitations whose email has since registered (any role) so the list reflects reality.
function refreshInvitationRegistrations() {
  db.prepare(
    "UPDATE invitations SET status = 'registered', registered_at = (SELECT u.created_at FROM users u WHERE u.email = invitations.email LIMIT 1)" +
    " WHERE status != 'registered' AND EXISTS (SELECT 1 FROM users u WHERE u.email = invitations.email)"
  ).run();
}
function parseInviteEmails(raw) {
  var list = Array.isArray(raw) ? raw : String(raw || '').split(/[\s,;]+/);
  var seen = {};
  var valid = [];
  var invalid = [];
  list.forEach(function (e) {
    var email = normalizeEmail(e);
    if (!email) return;
    if (seen[email]) return;
    seen[email] = true;
    if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) && email.length <= 254) valid.push(email);
    else invalid.push(email);
  });
  return { valid: valid, invalid: invalid };
}
async function sendInvitationEmail(opts) {
  var role = 'buyer'; // dealer accounts are created by an admin (invite link to set a password), not via signup
  var link = opts.base + '/buyer/signup.html?email=' + encodeURIComponent(opts.email) + '&invite=1';
  var pitch = role === 'dealer'
    ? '<p>CarFox is a marketplace where verified dealers list their cars to buyers across Egypt. As a dealer you get a storefront, buyer messages and WhatsApp leads, and inventory insights.</p>' +
      '<p>Create your dealer account below. Applications are reviewed by our team before listings go live.</p>'
    : '<p>CarFox is where buyers in Egypt browse cars from verified dealers only: save favourites, filter by governorate, and message dealers directly.</p>' +
      '<p>Create your free buyer account below to get started.</p>';
  var result = await resend.emails.send({
    from: 'CarFox <noreply@mawtiq.online>',
    to: opts.email,
    subject: "You've been invited to join CarFox",
    html: emailShell(
      "You've been invited to join CarFox",
      '<p>Hi there,</p>' +
      '<p>' + escapeHtmlForEmail(opts.inviterName || 'The CarFox team') + ' has invited you to join CarFox as a ' + (role === 'dealer' ? '<strong>dealer</strong>' : '<strong>buyer</strong>') + '.</p>' +
      pitch +
      '<p><a href="' + escapeHtmlForEmail(link) + '" style="display:inline-block;background:#1d4ed8;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:bold">' + (role === 'dealer' ? 'Apply as a dealer' : 'Create my account') + '</a></p>' +
      '<p style="color:#999;font-size:13px">Or copy this link into your browser: ' + escapeHtmlForEmail(link) + '</p>' +
      '<p style="color:#999;font-size:13px">If you were not expecting this invitation, you can ignore this email.</p>'
    )
  });
  // The Resend SDK resolves with { data: null, error } on API failures (bad key, unverified domain,
  // rejected recipient, Resend's own rate limit) instead of throwing, so turn that into a failure.
  if (!result || result.error || !result.data) {
    var err = new Error((result && result.error && (result.error.message || result.error.name)) || 'Email send failed');
    if (result && result.error) { err.code = result.error.name; err.statusCode = result.error.statusCode; }
    throw err;
  }
  return result.data;
}

// Signup links must point at a host we control: APP_URL, or, when it is unset, the request host
// only if it is localhost or a *.onrender.com service. Never an arbitrary Host header.
function invitationBaseUrl(req) {
  var configured = appBaseUrl();
  if (configured) return configured;
  var host = String(req.get('host') || '').toLowerCase();
  if (/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) || /^[a-z0-9-]+\.onrender\.com$/.test(host)) return req.protocol + '://' + host;
  return '';
}

// Admin: list invitations (newest first) with registration status.
app.get('/api/admin/invitations', requireAdmin, function (req, res) {
  refreshInvitationRegistrations();
  var limit = pageParams(req.query, 100, 500).limit;
  var rows = db
    .prepare(
      'SELECT i.id, i.email, i.role, i.invited_at, i.status, i.error, i.registered_at, i.invited_by, g.send_count,' +
      ' a.email AS invited_by_email, u.id AS user_id, u.role AS registered_role, COALESCE(u.email_verified, 0) AS registered_verified' +
      ' FROM invitations i' +
      ' JOIN (SELECT email, MAX(id) AS max_id, COUNT(*) AS send_count FROM invitations GROUP BY email) g ON g.max_id = i.id' +
      ' LEFT JOIN users a ON a.id = i.invited_by LEFT JOIN users u ON u.email = i.email' +
      ' ORDER BY datetime(i.invited_at) DESC, i.id DESC LIMIT ?'
    )
    .all(limit);
  var sent = invitesSentInWindow();
  res.set('Cache-Control', 'no-store');
  return res.json({
    invitations: rows.map(function (r) {
      return {
        id: r.id, email: r.email, role: r.role, invited_at: r.invited_at, status: r.status, error: r.error || null,
        send_count: Number(r.send_count) || 1,
        invited_by_email: r.invited_by_email || null,
        registered: r.status === 'registered' || !!r.user_id,
        registered_at: r.registered_at || null,
        registered_role: r.registered_role || null,
        registered_verified: !!Number(r.registered_verified),
        user_id: r.user_id || null
      };
    }),
    sent_last_24h: sent, daily_limit: INVITE_DAILY_LIMIT, remaining_today: Math.max(0, INVITE_DAILY_LIMIT - sent)
  });
});

// Admin: send invitation emails. Body: { emails: "a@x.com, b@y.com" | [...], role: "buyer" | "dealer" }.
app.post('/api/admin/invitations', requireAdmin, async function (req, res) {
  var body = req.body || {};
  var role = String(body.role || '').toLowerCase();
  if (role === 'dealer') return res.status(400).json({ error: 'Dealer accounts are created on the Dealers page (Create dealer).' });
  if (role !== 'buyer') return res.status(400).json({ error: 'Role must be buyer' });
  var parsed = parseInviteEmails(body.emails);
  if (!parsed.valid.length && !parsed.invalid.length) return res.status(400).json({ error: 'Enter at least one email address' });
  if (parsed.valid.length > INVITE_MAX_PER_REQUEST) {
    return res.status(400).json({ error: 'At most ' + INVITE_MAX_PER_REQUEST + ' addresses per request' });
  }

  // Skip addresses that already have an account.
  var toSend = [];
  var alreadyRegistered = [];
  parsed.valid.forEach(function (email) {
    var existing = db.prepare('SELECT id, role FROM users WHERE email = ?').get(email);
    if (existing) alreadyRegistered.push({ email: email, role: existing.role });
    else toSend.push(email);
  });

  var sentSoFar = invitesSentInWindow();
  if (toSend.length && sentSoFar + toSend.length > INVITE_DAILY_LIMIT) {
    return res.status(429).json({
      error: 'Daily invite limit reached: ' + sentSoFar + ' of ' + INVITE_DAILY_LIMIT + ' sent in the last 24 hours, ' +
        Math.max(0, INVITE_DAILY_LIMIT - sentSoFar) + ' left. Try again later or send fewer addresses.',
      sent_last_24h: sentSoFar, daily_limit: INVITE_DAILY_LIMIT
    });
  }

  var base = invitationBaseUrl(req);
  if (!base) return res.status(503).json({ error: 'APP_URL is not configured on the server, so invitation links cannot be built.' });
  var now = new Date().toISOString();
  var inviter = req.user;
  var results = await Promise.all(toSend.map(async function (email) {
    // Re-check right before writing so two concurrent requests cannot both slip past the pre-check
    // (not atomic without transactions, but closes the double-submit case within this process).
    if (invitesSentInWindow() >= INVITE_DAILY_LIMIT) {
      return { email: email, status: 'failed', error: 'Daily invite limit reached' };
    }
    // Append-only: every send is its own row, so the 24h limit counts emails actually sent.
    // The list endpoint collapses rows to the latest per address.
    var rowId = db.prepare("INSERT INTO invitations (email, role, invited_by, invited_at, status) VALUES (?, ?, ?, ?, 'sending')").run(email, role, inviter.id, now).lastInsertRowid;
    try {
      await sendInvitationEmail({ email: email, role: role, base: base, inviterName: inviter.full_name });
      db.prepare("UPDATE invitations SET status = 'sent', error = NULL WHERE id = ?").run(rowId);
      return { email: email, status: 'sent' };
    } catch (err) {
      var msg = String(err && err.message ? err.message : err).slice(0, 300);
      db.prepare("UPDATE invitations SET status = 'failed', error = ? WHERE id = ?").run(msg, rowId);
      console.error('Invitation email failed for', email, msg);
      return { email: email, status: 'failed', error: msg };
    }
  }));

  var sent = results.filter(function (r) { return r.status === 'sent'; });
  var failed = results.filter(function (r) { return r.status === 'failed'; });
  console.log('Admin', inviter.email, 'sent', sent.length, role, 'invitation(s)', failed.length ? '(' + failed.length + ' failed)' : '');
  return res.json({
    sent: sent.map(function (r) { return r.email; }),
    failed: failed,
    already_registered: alreadyRegistered,
    invalid: parsed.invalid,
    sent_last_24h: invitesSentInWindow(), daily_limit: INVITE_DAILY_LIMIT
  });
});

// Admin: suspend / unsuspend a buyer
function setBuyerSuspended(req, res, suspended) {
  var id = Number(req.params.id);
  var reason = req.body && req.body.reason ? String(req.body.reason).trim().slice(0, 500) : null;
  var user = db.prepare('SELECT id, email, full_name, role FROM users WHERE id = ?').get(id);
  if (!user) return res.status(404).json({ error: 'Not found' });
  if (user.role !== 'buyer') return res.status(400).json({ error: 'Only buyer accounts can be suspended here' });
  if (suspended) {
    db.prepare('UPDATE users SET suspended = 1, suspension_reason = ?, suspended_at = ? WHERE id = ?')
      .run(reason, new Date().toISOString(), id);
  } else {
    db.prepare('UPDATE users SET suspended = 0, suspension_reason = NULL, suspended_at = NULL WHERE id = ?').run(id);
  }
  sendSuspensionEmail({ kind: 'buyer', email: user.email, name: user.full_name, suspended: suspended, reason: reason })
    .catch(function (err) { console.error('Failed to send suspension email:', err); });
  var updated = db.prepare('SELECT id, email, full_name, role, suspended, suspension_reason, suspended_at FROM users WHERE id = ?').get(id);
  updated.suspended = !!updated.suspended;
  return res.json({ user: updated });
}
app.patch('/api/admin/users/:id/suspend', requireAdmin, function (req, res) {
  return setBuyerSuspended(req, res, true);
});
app.patch('/api/admin/users/:id/unsuspend', requireAdmin, function (req, res) {
  return setBuyerSuspended(req, res, false);
});

// Admin: management list of approved dealerships (plan usage, views, suspension)
// Admin: create a dealer (approved dealership + invite-pending user) and email the set-password invite.
app.post('/api/admin/dealers', requireAdmin, async function (req, res) {
  const b = req.body || {};
  const clean = function (v, max) { return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max); };
  const ownerName = clean(b.owner_name, 120);
  const email = normalizeEmail(b.email);
  const businessName = clean(b.business_name, 150);
  const licenseNumber = clean(b.license_number, 80);
  const phone = clean(b.phone, 40);
  const whatsapp = clean(b.whatsapp, 40);
  const address = clean(b.address, 300);
  const governorateInput = clean(b.governorate, 80);
  if (!ownerName || !businessName || !licenseNumber || !phone || !address || !governorateInput) {
    return res.status(400).json({ error: 'Please fill in every required field.' });
  }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 254) return res.status(400).json({ error: 'Enter a valid email address.' });
  if (!/^[+0-9][0-9 ()-]{6,}$/.test(phone)) return res.status(400).json({ error: 'Enter a valid phone number.' });
  if (whatsapp && !/^[+0-9][0-9 ()-]{6,}$/.test(whatsapp)) return res.status(400).json({ error: 'Enter a valid WhatsApp number, or leave it empty.' });
  const gov = db.prepare('SELECT name FROM governorates WHERE name = ? COLLATE NOCASE').get(governorateInput);
  if (!gov) return res.status(400).json({ error: 'Choose a governorate from the list.' });
  if (db.prepare('SELECT id FROM users WHERE email = ?').get(email)) {
    return res.status(409).json({ error: 'An account with this email already exists.' });
  }
  const now = new Date().toISOString();
  // Unusable password until the dealer sets one from the invite link.
  const unusableHash = bcrypt.hashSync(crypto.randomBytes(32).toString('hex'), 10);
  let userRow;
  try {
    db.prepare("INSERT INTO users (email, password_hash, full_name, role, email_verified, invite_pending, created_at) VALUES (?, ?, ?, 'dealer', 0, 1, ?)")
      .run(email, unusableHash, ownerName, now);
    userRow = db.prepare('SELECT id, email, full_name FROM users WHERE email = ?').get(email);
    db.prepare(
      "INSERT INTO dealerships (user_id, business_name, license_number, address, city, state, zip, phone, whatsapp, status, governorate, approved_at, approved_by, created_at)" +
      " VALUES (?, ?, ?, ?, ?, '', '', ?, ?, 'approved', ?, ?, ?, ?)"
    ).run(userRow.id, businessName, licenseNumber, address, gov.name, phone, whatsapp || null, gov.name, now, req.user.id, now);
  } catch (err) {
    // No transactions on Turso: undo the user row so the admin can retry with the same email.
    if (userRow) { try { db.prepare('DELETE FROM users WHERE id = ?').run(userRow.id); } catch (_) {} }
    if (String(err && err.message || '').toUpperCase().indexOf('UNIQUE') !== -1) return res.status(409).json({ error: 'An account with this email already exists.' });
    console.error('Create dealer failed:', err);
    return res.status(500).json({ error: 'Could not create the dealer.' });
  }
  const dealership = db.prepare('SELECT id, business_name FROM dealerships WHERE user_id = ?').get(userRow.id);
  const invite = await issueDealerInvite(req, userRow, businessName, req.user.id);
  return res.status(201).json({ dealer: { id: dealership.id, user_id: userRow.id, business_name: dealership.business_name, owner_email: email }, invite: invite });
});

// Admin: send a new invite (revokes the previous link) to a dealer who hasn't set a password yet.
app.post('/api/admin/dealers/:id/invite', requireAdmin, async function (req, res) {
  const row = db
    .prepare('SELECT d.id, d.business_name, u.id AS user_id, u.email, u.full_name, u.invite_pending FROM dealerships d JOIN users u ON u.id = d.user_id WHERE d.id = ?')
    .get(Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Dealer not found' });
  if (!Number(row.invite_pending)) return res.status(400).json({ error: 'This dealer has already set a password.' });
  const last = db.prepare('SELECT created_at FROM dealer_invites WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(row.user_id);
  if (last && Date.now() - new Date(last.created_at).getTime() < 30 * 1000) {
    return res.status(429).json({ error: 'An invite was just sent. Wait a moment before sending another.' });
  }
  const invite = await issueDealerInvite(req, { id: row.user_id, email: row.email, full_name: row.full_name }, row.business_name, req.user.id);
  return res.status(invite.sent ? 200 : 502).json({ invite: invite, error: invite.sent ? undefined : 'The invite email could not be sent: ' + invite.error });
});

// Admin: Market report — what buyers search for across the whole platform over a Cairo-date range. Anonymous:
// search_events holds no IP or user. Counts are per search (a search for "Toyota,Kia" counts once for each make).
const MARKET_PRICE_BUCKETS = [
  { label: 'Under 250k EGP', max: 250000 }, { label: '250k–500k EGP', max: 500000 }, { label: '500k–750k EGP', max: 750000 },
  { label: '750k–1M EGP', max: 1000000 }, { label: '1M–1.5M EGP', max: 1500000 }, { label: '1.5M–2M EGP', max: 2000000 },
  { label: '2M–3M EGP', max: 3000000 }, { label: '3M+ EGP', max: Infinity }
];
const MARKET_YEAR_BUCKETS = [
  { label: '2024 or newer', min: 2024 }, { label: '2020–2023', min: 2020 }, { label: '2015–2019', min: 2015 },
  { label: '2010–2014', min: 2010 }, { label: 'Before 2010', min: -Infinity }
];
app.get('/api/admin/market-report', requireAdmin, function (req, res) {
  const range = parseReportRange(req.query);
  if (range.error) return res.status(400).json({ error: range.error });
  const win = reportUtcWindow(range);
  const b = reportBuckets(range);
  const index = {};
  b.buckets.forEach(function (x, i) { index[x.key] = i; });
  const series = b.buckets.map(function () { return 0; });
  const rows = db.prepare('SELECT * FROM search_events WHERE created_at >= ? AND created_at < ?').all(win.start, win.end)
    .filter(function (r) { const ms = reportMs(r.created_at); if (!reportInRange(ms, range)) return false; r._ms = ms; return true; });

  const tallies = {};
  const bump = function (name, key) { if (key == null || key === '') return; const t = (tallies[name] = tallies[name] || {}); t[key] = (t[key] || 0) + 1; };
  const split = function (v) { return v ? String(v).split(',').map(function (x) { return x.trim(); }).filter(Boolean) : []; };
  const price = MARKET_PRICE_BUCKETS.map(function (x) { return { label: x.label, count: 0 }; });
  const years = MARKET_YEAR_BUCKETS.map(function (x) { return { label: x.label, count: 0 }; });
  let noPrice = 0, noYear = 0, zero = 0, withText = 0, verified = 0;
  rows.forEach(function (r) {
    const i = index[reportBucketKey(r._ms, b.group)];
    if (i != null) series[i] += 1;
    if (!Number(r.results_count)) zero += 1;
    if (r.query_text) { withText += 1; bump('keywords', String(r.query_text).toLowerCase()); }
    if (Number(r.verified_only)) verified += 1;
    const makes = split(r.make);
    makes.forEach(function (m) { bump('makes', m); });
    if (makes.length === 1 && r.model) bump('models', makes[0] + ' ' + r.model);
    split(r.city).forEach(function (c) { bump('governorates', c); });
    split(r.fuel_type).forEach(function (x) { bump('fuel', x); });
    split(r.body_type).forEach(function (x) { bump('body', x); });
    if (r.transmission) bump('transmission', r.transmission);
    split(r.car_condition).forEach(function (x) { bump('condition', x === 'new' ? 'New' : x === 'used' ? 'Used' : x); });
    const budget = r.price_max != null ? Number(r.price_max) : r.price_min != null ? Number(r.price_min) : null;
    if (budget == null) noPrice += 1;
    else for (let k = 0; k < MARKET_PRICE_BUCKETS.length; k++) { if (budget < MARKET_PRICE_BUCKETS[k].max) { price[k].count += 1; break; } }
    const yr = r.year_min != null ? Number(r.year_min) : r.year_max != null ? Number(r.year_max) : null;
    if (yr == null) noYear += 1;
    else for (let k = 0; k < MARKET_YEAR_BUCKETS.length; k++) { if (yr >= MARKET_YEAR_BUCKETS[k].min) { years[k].count += 1; break; } }
  });
  const top = function (name, limit) {
    const t = tallies[name] || {};
    return Object.keys(t).map(function (k) { return { label: k, count: t[k] }; })
      .sort(function (a, c) { return c.count - a.count || a.label.localeCompare(c.label); })
      .slice(0, limit || 10);
  };
  const countIn = function (table) {
    return db.prepare('SELECT created_at FROM ' + table + ' WHERE created_at >= ? AND created_at < ?').all(win.start, win.end)
      .filter(function (r) { return reportInRange(reportMs(r.created_at), range); }).length;
  };
  res.set('Cache-Control', 'no-store');
  return res.json({
    from: range.from, to: range.to, days: range.days, group: b.group, buckets: b.buckets, searches_series: series,
    totals: {
      searches: rows.length, zero_result_searches: zero, keyword_searches: withText, verified_only_searches: verified,
      views: countIn('view_events'), engagements: countIn('engagement_events')
    },
    makes: top('makes', 10),
    models: top('models', 10),
    governorates: top('governorates', 15),
    price_budget: price.concat([{ label: 'No price filter', count: noPrice }]),
    year_demand: years.concat([{ label: 'No year filter', count: noYear }]),
    fuel: top('fuel', 20),
    body_type: top('body', 20),
    transmission: top('transmission', 20),
    condition: top('condition', 20),
    keywords: top('keywords', 20),
    tracking_since: reportTrackingSince()
  });
});

// Admin sanity check for the event logs: rows in the last 24h, all-time and the newest timestamp per table.
app.get('/api/admin/event-log-stats', requireAdmin, function (req, res) {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const stats = {};
  ['view_events', 'search_events', 'engagement_events'].forEach(function (t) {
    const r = db.prepare('SELECT COUNT(*) AS total, SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS last_24h, MAX(created_at) AS latest FROM ' + t).get(since);
    stats[t] = { last_24h: Number(r.last_24h) || 0, total: Number(r.total) || 0, latest: r.latest || null };
  });
  res.set('Cache-Control', 'no-store');
  return res.json({ since: since, tables: stats });
});

app.get('/api/admin/dealers', requireAdmin, function (req, res) {
  var rows = db
    .prepare(
      `SELECT
         d.id, d.business_name, d.phone, d.city, d.governorate, d.created_at,
         d.plan AS plan, d.listing_limit, d.suspended, d.suspension_reason, d.suspended_at,
         u.id AS user_id, u.email AS owner_email, u.full_name AS owner_name, COALESCE(u.invite_pending, 0) AS invite_pending,
         (SELECT i.created_at || '|' || i.expires_at || '|' || COALESCE(i.email_status, '') FROM dealer_invites i WHERE i.user_id = u.id ORDER BY i.id DESC LIMIT 1) AS last_invite,
         (SELECT COUNT(*) FROM vehicles v WHERE v.dealership_id = d.id AND v.status IN ('active', 'paused', 'sold')) AS listings_used,
         (SELECT COUNT(*) FROM vehicles v WHERE v.dealership_id = d.id AND v.status = 'active') AS active_listings,
         (SELECT COALESCE(SUM(v.views), 0) FROM vehicles v WHERE v.dealership_id = d.id) AS total_views,
         (SELECT COUNT(*) FROM engagement_events e WHERE e.dealership_id = d.id AND e.created_at >= ?) AS engagements_30d
       FROM dealerships d
       JOIN users u ON u.id = d.user_id
       WHERE d.status = 'approved'
       ORDER BY d.business_name COLLATE NOCASE ASC`
    )
    .all(new Date(Date.now() - ENGAGEMENT_WINDOW_MS).toISOString());
  return res.json({
    dealers: rows.map(function (r) {
      return {
        id: r.id,
        user_id: r.user_id,
        business_name: r.business_name,
        owner_email: r.owner_email,
        owner_name: r.owner_name,
        phone: r.phone,
        governorate: r.governorate || r.city || null,
        created_at: r.created_at,
        plan: r.plan || 'basic',
        listing_limit: r.listing_limit != null ? r.listing_limit : DEALER_PLANS.basic.listing_limit,
        listings_used: r.listings_used,
        active_listings: r.active_listings,
        total_views: r.total_views,
        engagements_30d: r.engagements_30d,
        suspended: !!r.suspended,
        suspension_reason: r.suspension_reason || null,
        suspended_at: r.suspended_at || null,
        invite_pending: !!Number(r.invite_pending),
        invite: (function () {
          if (!r.last_invite) return null;
          const p = String(r.last_invite).split('|');
          return { sent_at: p[0] || null, expires_at: p[1] || null, email_status: p[2] || null };
        })()
      };
    })
  });
});

// Admin: set a dealership's membership plan and listing limit
app.patch('/api/admin/dealerships/:id/plan', requireAdmin, function (req, res) {
  var id = Number(req.params.id);
  var body = req.body || {};
  var plan = String(body.plan || '').trim().toLowerCase();
  if (!DEALER_PLANS[plan]) {
    return res.status(400).json({ error: 'plan must be one of: ' + Object.keys(DEALER_PLANS).join(', ') });
  }
  var limit;
  if (plan === 'custom') {
    limit = Number(body.listing_limit);
    if (!Number.isInteger(limit) || limit < 0 || limit > 100000) {
      return res.status(400).json({ error: 'listing_limit must be a whole number between 0 and 100000' });
    }
  } else {
    limit = DEALER_PLANS[plan].listing_limit;
  }
  var row = db.prepare('SELECT id FROM dealerships WHERE id = ?').get(id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  db.prepare('UPDATE dealerships SET plan = ?, listing_limit = ? WHERE id = ?').run(plan, limit, id);
  var updated = db.prepare('SELECT id, business_name, status, plan AS plan, listing_limit FROM dealerships WHERE id = ?').get(id);
  return res.json({ dealership: updated });
});

// Auth: current user (and dealership for dealers)
app.get('/api/auth/me', function (req, res) {
  const header = req.headers.authorization || '';
  const parts = header.split(' ');
  if (parts[0] !== 'Bearer' || !parts[1]) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  let decoded;
  try {
    decoded = verifySiteToken(parts[1]);
  } catch (_) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const user = db
    .prepare('SELECT id, email, full_name, role, phone, created_at, avatar_url, suspended, suspension_reason, suspended_at FROM users WHERE id = ?')
    .get(decoded.sub);
  if (!user) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  // Admins have no site session (they use /api/admin/me); a leftover admin site token from before the split is dead.
  if (user.role === 'admin') {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  if (user.role === 'dealer') {
    const d = db
      .prepare(
        'SELECT id, business_name, status, phone, address, city, governorate, whatsapp, plan AS plan, listing_limit, suspended, suspension_reason, suspended_at, logo_url, website, lat, lng FROM dealerships WHERE user_id = ?'
      )
      .get(user.id);
    return res.json({
      user: {
        id: user.id,
        email: user.email,
        full_name: user.full_name,
        role: user.role,
        avatar_url: user.avatar_url || null,
        created_at: user.created_at,
        suspended: !!user.suspended,
        suspension_reason: user.suspension_reason || null
      },
      dealership: d
        ? {
            id: d.id,
            business_name: d.business_name,
            status: d.status,
            phone: d.phone || null,
            address: d.address || null,
            governorate: (d.governorate || d.city) || null,
            whatsapp: d.whatsapp || null,
            plan: d.plan || 'basic',
            listing_limit: d.listing_limit != null ? d.listing_limit : DEALER_PLANS.basic.listing_limit,
            suspended: !!d.suspended,
            suspension_reason: d.suspension_reason || null,
            suspended_at: d.suspended_at || null,
            logo_url: d.logo_url || null,
            website: d.website || null,
            lat: d.lat != null ? d.lat : null,
            lng: d.lng != null ? d.lng : null
          }
        : null
    });
  }
  const payload = {
    id: user.id,
    email: user.email,
    full_name: user.full_name,
    role: user.role,
    avatar_url: user.avatar_url || null,
    created_at: user.created_at,
    suspended: !!user.suspended,
    suspension_reason: user.suspension_reason || null
  };
  if (user.role === 'buyer' && user.phone) payload.phone = user.phone;
  return res.json({ user: payload });
});

app.patch('/api/dealer/profile', function (req, res) {
  const header = req.headers.authorization || '';
  const parts = header.split(' ');
  if (parts[0] !== 'Bearer' || !parts[1]) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  let decoded;
  try {
    decoded = verifySiteToken(parts[1]);
  } catch (_) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const dealership = db
    .prepare('SELECT id, phone, address, city, whatsapp FROM dealerships WHERE user_id = ?')
    .get(decoded.sub);
  if (!dealership) {
    return res.status(404).json({ error: 'Dealership not found' });
  }

  const body = req.body || {};
  const whatsapp = body.whatsapp != null ? String(body.whatsapp).trim() : null;
  const phone = body.phone != null ? String(body.phone).trim() : null;
  const address = body.address != null ? String(body.address).trim() : null;
  const governorate = body.governorate != null ? String(body.governorate).trim() : null;

  const updates = [];
  const params = [];
  if (whatsapp !== null) { updates.push('whatsapp = ?'); params.push(whatsapp || null); }
  if (phone !== null) { updates.push('phone = ?'); params.push(phone || null); }
  if (address !== null) { updates.push('address = ?'); params.push(address || null); }
  if (governorate !== null) {
    updates.push('city = ?');
    updates.push('governorate = ?');
    params.push(governorate || null);
    params.push(governorate || null);
  }

  if (body.website !== undefined) {
    const raw = body.website == null ? '' : String(body.website).trim();
    let website = null;
    if (raw) {
      const candidate = /^https?:\/\//i.test(raw) ? raw : 'https://' + raw;
      try {
        const u = new URL(candidate);
        if (!/^https?:$/.test(u.protocol) || u.hostname.indexOf('.') === -1) throw new Error('bad');
        website = u.toString();
      } catch (_) {
        return res.status(400).json({ error: 'Website must be a valid URL, e.g. https://example.com' });
      }
    }
    updates.push('website = ?');
    params.push(website);
  }
  if (body.lat !== undefined || body.lng !== undefined) {
    if (body.lat == null || body.lat === '' || body.lng == null || body.lng === '') {
      updates.push('lat = NULL');
      updates.push('lng = NULL');
    } else {
      const lat = Number(body.lat);
      const lng = Number(body.lng);
      if (!isFinite(lat) || !isFinite(lng) || lat < 21 || lat > 32.5 || lng < 24 || lng > 37) {
        return res.status(400).json({ error: 'Location must be inside Egypt' });
      }
      updates.push('lat = ?');
      params.push(Math.round(lat * 1e6) / 1e6);
      updates.push('lng = ?');
      params.push(Math.round(lng * 1e6) / 1e6);
    }
  }

  if (!updates.length) return res.status(400).json({ error: 'Nothing to update' });

  params.push(dealership.id);
  db.prepare('UPDATE dealerships SET ' + updates.join(', ') + ' WHERE id = ?').run(...params);
  const updated = db
    .prepare('SELECT business_name, phone, address, city, governorate, whatsapp, website, lat, lng, logo_url FROM dealerships WHERE id = ?')
    .get(dealership.id);
  return res.json({ dealership: updated });
});

// Upload / replace profile picture
app.post('/api/user/avatar', function (req, res, next) {
  photoUpload.single('photo')(req, res, function (err) {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ error: 'Photo must be 10 MB or smaller' });
      }
      return res.status(400).json({ error: err.message || 'Upload error' });
    }
    next();
  });
}, async function (req, res) {
  // Verify JWT manually (works for buyer and dealer)
  const header = req.headers.authorization || '';
  const parts = header.split(' ');
  if (parts[0] !== 'Bearer' || !parts[1]) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  let decoded;
  try {
    decoded = verifySiteToken(parts[1]);
  } catch (_) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const user = db.prepare('SELECT id, avatar_url FROM users WHERE id = ?').get(decoded.sub);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });

  if (!req.file) return res.status(400).json({ error: 'No photo provided' });

  if (!r2Configured()) {
    return res.status(503).json({ error: 'File storage not configured' });
  }

  // Delete old avatar from R2 if exists
  if (user.avatar_url) {
    const oldKey = publicUrlToKey(user.avatar_url);
    if (oldKey) {
      try {
        await r2.send(new DeleteObjectCommand({ Bucket: r2Bucket, Key: oldKey }));
      } catch (_) { /* ignore */ }
    }
  }

  // Process image: resize to 200x200 JPEG
  let jpegBuffer;
  try {
    jpegBuffer = await sharp(req.file.buffer)
      .resize(200, 200, { fit: 'cover', position: 'centre' })
      .jpeg({ quality: 85 })
      .toBuffer();
  } catch (e) {
    return res.status(400).json({ error: 'Could not process image' });
  }

  const key = 'avatars/' + user.id + '/' + Date.now() + '.jpg';
  const publicBase = String(r2PublicUrl).replace(/\/$/, '');

  try {
    await r2.send(new PutObjectCommand({
      Bucket: r2Bucket,
      Key: key,
      Body: jpegBuffer,
      ContentType: 'image/jpeg',
    }));
  } catch (e) {
    console.error('R2 PutObject failed for avatar:', e.message);
    return res.status(500).json({ error: 'Upload failed' });
  }

  const avatarUrl = publicBase + '/' + key;
  db.prepare('UPDATE users SET avatar_url = ? WHERE id = ?').run(avatarUrl, user.id);

  return res.json({ avatar_url: avatarUrl });
});

// Upload / replace the dealership logo (stored in R2 like avatars)
app.post('/api/dealer/logo', function (req, res, next) {
  photoUpload.single('logo')(req, res, function (err) {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: 'Logo must be 10 MB or smaller' });
      return res.status(400).json({ error: err.message || 'Upload error' });
    }
    next();
  });
}, requireDealer, async function (req, res) {
  if (!req.file) return res.status(400).json({ error: 'No logo provided' });
  if (!r2Configured()) return res.status(503).json({ error: 'File storage not configured' });

  const current = db.prepare('SELECT logo_url FROM dealerships WHERE id = ?').get(req.dealership.id);
  if (current && current.logo_url) {
    const oldKey = publicUrlToKey(current.logo_url);
    if (oldKey) {
      try { await r2.send(new DeleteObjectCommand({ Bucket: r2Bucket, Key: oldKey })); } catch (_) { /* ignore */ }
    }
  }

  let pngBuffer;
  try {
    pngBuffer = await sharp(req.file.buffer)
      .resize(512, 512, { fit: 'inside', withoutEnlargement: true })
      .png({ compressionLevel: 9 })
      .toBuffer();
  } catch (e) {
    return res.status(400).json({ error: 'Could not process image' });
  }

  const key = 'dealer-logos/' + req.dealership.id + '/' + Date.now() + '.png';
  const publicBase = String(r2PublicUrl).replace(/\/$/, '');
  try {
    await r2.send(new PutObjectCommand({ Bucket: r2Bucket, Key: key, Body: pngBuffer, ContentType: 'image/png' }));
  } catch (e) {
    console.error('R2 PutObject failed for dealer logo:', e.message);
    return res.status(500).json({ error: 'Upload failed' });
  }
  const logoUrl = publicBase + '/' + key;
  db.prepare('UPDATE dealerships SET logo_url = ? WHERE id = ?').run(logoUrl, req.dealership.id);
  return res.json({ logo_url: logoUrl });
});

// Short admin URL -> admin dashboard


// Admin dashboard: every number the overview page needs, in one request.
// Timestamps in the DB are a mix of ISO strings and SQLite 'YYYY-MM-DD HH:MM:SS' defaults,
// so comparisons go through datetime() which understands both.
// Admin: paginated listing management (all statuses), with search and governorate filter.
app.get('/api/admin/listings', requireAdmin, function (req, res) {
  const status = String(req.query.status || 'all').toLowerCase();
  const allowed = { all: true, active: true, paused: true, sold: true, draft: true, archived: true, promoted: true };
  const q = String(req.query.q || '').trim().toLowerCase();
  const governorate = String(req.query.governorate || '').trim();
  const paging = pageParams(req.query, 25, 100);
  const limit = paging.limit;
  const page = paging.page;

  let where = ' WHERE 1 = 1';
  const params = [];
  if (status === 'promoted') where += ' AND ' + PROMO_CURRENT_SQL;
  else if (allowed[status] && status !== 'all') { where += ' AND v.status = ?'; params.push(status); }
  if (q) {
    const like = '%' + q.replace(/[%_\\]/g, function (ch) { return '\\' + ch; }) + '%';
    // "23" or "#23" also matches the ad id (the Reports page links here with ?q=<id>).
    const idQuery = /^#?\d+$/.test(q) ? parseInt(q.replace('#', ''), 10) : null;
    where += " AND (LOWER(COALESCE(v.year, '') || ' ' || COALESCE(v.make, '') || ' ' || COALESCE(v.model, '') || ' ' || COALESCE(v.trim, '')) LIKE ? ESCAPE '\\'" +
      " OR LOWER(d.business_name) LIKE ? ESCAPE '\\'" + (idQuery ? ' OR v.id = ?' : '') + ')';
    params.push(like, like);
    if (idQuery) params.push(idQuery);
  }
  if (governorate) { where += ' AND COALESCE(d.governorate, d.city) = ?'; params.push(governorate); }

  const from = ' FROM vehicles v JOIN dealerships d ON d.id = v.dealership_id';
  const total = db.prepare('SELECT COUNT(*) AS n' + from + where).get(...params).n;
  const since30 = new Date(Date.now() - ENGAGEMENT_WINDOW_MS).toISOString();
  const rows = db
    .prepare(
      'SELECT v.id, v.year, v.make, v.model, v.trim, v.price, v.status, COALESCE(v.views, 0) AS views,' +
      ' v.created_at, v.published_at, v.updated_at, COALESCE(v.admin_paused, 0) AS admin_paused, v.admin_pause_reason, v.admin_paused_at,' +
      ' COALESCE(v.trust_score, 0) AS trust_score,' +
      ' COALESCE(v.promoted, 0) AS promoted, v.promoted_from, v.promoted_until, v.promoted_at,' +
      ' ' + PROMO_ACTIVE_SQL + ' AS promo_live, ' + PROMO_CURRENT_SQL + ' AS promo_current,' +
      ' (SELECT u.email FROM users u WHERE u.id = v.promoted_by) AS promoted_by_email,' +
      ' d.id AS dealership_id, d.business_name AS dealer_name, COALESCE(d.governorate, d.city) AS governorate,' +
      ' (SELECT p.url FROM vehicle_photos p WHERE p.vehicle_id = v.id ORDER BY p.is_primary DESC, p.display_order ASC LIMIT 1) AS photo_url,' +
      ' (SELECT COUNT(*) FROM vehicle_photos p WHERE p.vehicle_id = v.id) AS photo_count,' +
      ' (SELECT COUNT(*) FROM engagement_events e WHERE e.vehicle_id = v.id AND e.created_at >= ?) AS engagements_30d' +
      from + where +
      ' ORDER BY datetime(v.created_at) DESC, v.id DESC LIMIT ? OFFSET ?'
    )
    .all(since30, ...params, limit, (page - 1) * limit);

  const counts = { all: 0 };
  db.prepare('SELECT status, COUNT(*) AS n FROM vehicles GROUP BY status').all().forEach(function (r) {
    counts[r.status] = Number(r.n); counts.all += Number(r.n);
  });
  counts.promoted = Number(db.prepare('SELECT COUNT(*) AS n FROM vehicles v WHERE ' + PROMO_CURRENT_SQL).get().n);
  const governorates = db
    .prepare("SELECT DISTINCT COALESCE(d.governorate, d.city) AS g FROM vehicles v JOIN dealerships d ON d.id = v.dealership_id WHERE COALESCE(d.governorate, d.city) IS NOT NULL AND COALESCE(d.governorate, d.city) != '' ORDER BY g COLLATE NOCASE")
    .all().map(function (r) { return r.g; });

  res.set('Cache-Control', 'no-store');
  return res.json({
    listings: rows.map(function (r) {
      return Object.assign({}, r, {
        admin_paused: !!Number(r.admin_paused),
        promoted: !!Number(r.promoted),
        promo_live: !!Number(r.promo_live),
        promo_current: !!Number(r.promo_current),
        title: vehicleTitle(r)
      });
    }),
    total: total, page: page, limit: limit, pages: Math.max(1, Math.ceil(total / limit)),
    counts: counts, governorates: governorates
  });
});

// Admin: force-pause a listing for a policy reason. The dealer cannot resume it.
app.post('/api/admin/listings/:id/unpublish', requireAdmin, function (req, res) {
  const id = Number(req.params.id);
  const reason = String((req.body || {}).reason || '').trim();
  if (!id) return res.status(400).json({ error: 'Invalid listing id' });
  if (!reason) return res.status(400).json({ error: 'A reason is required' });
  if (reason.length > 500) return res.status(400).json({ error: 'Reason is too long (max 500 characters)' });
  const v = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(id);
  if (!v) return res.status(404).json({ error: 'Listing not found' });
  if (v.status !== 'active' && v.status !== 'paused') {
    return res.status(400).json({ error: 'Only active or paused listings can be unpublished' });
  }
  const now = new Date().toISOString();
  db.prepare("UPDATE vehicles SET status = 'paused', admin_paused = 1, admin_pause_reason = ?, admin_paused_at = ?, updated_at = ? WHERE id = ?")
    .run(reason, now, now, id);
  recomputeCarValuesForModel(v.make, v.model);
  const owner = db.prepare('SELECT u.email, u.full_name, d.business_name FROM dealerships d JOIN users u ON u.id = d.user_id WHERE d.id = ?').get(v.dealership_id);
  if (owner) {
    sendListingModerationEmail({ email: owner.email, dealerName: owner.full_name || owner.business_name, carTitle: vehicleTitle(v), reason: reason, unpublished: true })
      .catch(function (err) { console.error('Failed to send listing unpublished email:', err); });
  }
  return res.json({ vehicle: db.prepare('SELECT * FROM vehicles WHERE id = ?').get(id) });
});

// Admin: undo an admin pause and put the listing back live.
app.post('/api/admin/listings/:id/republish', requireAdmin, function (req, res) {
  const id = Number(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid listing id' });
  const v = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(id);
  if (!v) return res.status(404).json({ error: 'Listing not found' });
  if (!Number(v.admin_paused)) return res.status(400).json({ error: 'This listing was not paused by an admin' });
  const now = new Date().toISOString();
  db.prepare("UPDATE vehicles SET status = 'active', admin_paused = 0, admin_pause_reason = NULL, admin_paused_at = NULL, updated_at = ? WHERE id = ?")
    .run(now, id);
  recomputeCarValuesForModel(v.make, v.model);
  const owner = db.prepare('SELECT u.email, u.full_name, d.business_name FROM dealerships d JOIN users u ON u.id = d.user_id WHERE d.id = ?').get(v.dealership_id);
  if (owner) {
    sendListingModerationEmail({ email: owner.email, dealerName: owner.full_name || owner.business_name, carTitle: vehicleTitle(v), unpublished: false })
      .catch(function (err) { console.error('Failed to send listing republished email:', err); });
  }
  return res.json({ vehicle: db.prepare('SELECT * FROM vehicles WHERE id = ?').get(id) });
});

// Admin: promote (feature) an active listing. Body: { days: 7|14|30|1..365 } from now, or { from, until } as
// ISO dates (custom range; from may be in the future = scheduled). Replaces any current promotion.
app.post('/api/admin/listings/:id/promote', requireAdmin, function (req, res) {
  const id = Number(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid listing id' });
  const v = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(id);
  if (!v) return res.status(404).json({ error: 'Listing not found' });
  if (v.status !== 'active') return res.status(400).json({ error: 'Only active listings can be promoted' });
  const body = req.body || {};
  const now = new Date();
  let from = now;
  let until = null;
  if (body.days != null && body.days !== '') {
    const days = Number(body.days);
    if (!Number.isInteger(days) || days < 1 || days > 365) return res.status(400).json({ error: 'Duration must be 1–365 days' });
    until = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
  } else {
    const f = body.from ? new Date(body.from) : now;
    const u = body.until ? new Date(body.until) : null;
    if (isNaN(f.getTime()) || !u || isNaN(u.getTime())) return res.status(400).json({ error: 'Choose a duration or a valid date range' });
    from = f < now ? now : f;
    until = u;
  }
  if (until <= now) return res.status(400).json({ error: 'The end date must be in the future' });
  if (until <= from) return res.status(400).json({ error: 'The end date must be after the start date' });
  if (until.getTime() - from.getTime() > 366 * 24 * 60 * 60 * 1000) return res.status(400).json({ error: 'A promotion can last at most a year' });
  db.prepare('UPDATE vehicles SET promoted = 1, promoted_from = ?, promoted_until = ?, promoted_by = ?, promoted_at = ? WHERE id = ?')
    .run(from.toISOString(), until.toISOString(), req.user.id, now.toISOString(), id);
  console.log('Admin', req.user.email, 'promoted listing', id, from.toISOString(), '→', until.toISOString());
  return res.json({ id: id, promoted: true, promoted_from: from.toISOString(), promoted_until: until.toISOString() });
});

// Admin: end a promotion early (or cancel a scheduled one). The end date becomes "now" for the record.
app.post('/api/admin/listings/:id/unpromote', requireAdmin, function (req, res) {
  const id = Number(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid listing id' });
  const v = db.prepare('SELECT id, promoted, promoted_until FROM vehicles WHERE id = ?').get(id);
  if (!v) return res.status(404).json({ error: 'Listing not found' });
  const nowIso = new Date().toISOString();
  const endedAt = v.promoted_until && v.promoted_until < nowIso ? v.promoted_until : nowIso;
  db.prepare('UPDATE vehicles SET promoted = 0, promoted_until = ? WHERE id = ?').run(endedAt, id);
  console.log('Admin', req.user.email, 'ended promotion for listing', id);
  return res.json({ id: id, promoted: false, promoted_until: endedAt });
});

// Admin: hard delete a listing (spam / scam), including its photos in R2.
app.delete('/api/admin/listings/:id', requireAdmin, async function (req, res) {
  const id = Number(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid listing id' });
  const v = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(id);
  if (!v) return res.status(404).json({ error: 'Listing not found' });
  try {
    const result = await hardDeleteVehicle(id);
    console.log('Admin', req.user.email, 'deleted listing', id, vehicleTitle(v), result);
    return res.json({ deleted: true, id: id, photos: result.photos, photos_deleted_from_r2: result.photos_deleted_from_r2 });
  } catch (e) {
    console.error('Admin delete failed for listing', id, e);
    return res.status(500).json({ error: 'Delete failed' });
  }
});

// Admin: full trust record for one listing (notes, who verified, auto-clear rules).
app.get('/api/admin/listings/:id/trust', requireAdmin, function (req, res) {
  const id = Number(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid listing id' });
  const v = db.prepare('SELECT v.id, v.year, v.make, v.model, v.trim, v.status, d.business_name AS dealer_name FROM vehicles v JOIN dealerships d ON d.id = v.dealership_id WHERE v.id = ?').get(id);
  if (!v) return res.status(404).json({ error: 'Listing not found' });
  res.set('Cache-Control', 'no-store');
  return res.json({
    listing: { id: v.id, title: vehicleTitle(v), status: v.status, dealer_name: v.dealer_name },
    trust: getTrustRecord(id, { admin: true }),
    factors: TRUST_FACTORS.map(function (f) { return { key: f.key, label: f.label, points: f.points }; })
  });
});

// Admin: set which factors are verified (+ optional notes). Body: { factors: { vin: { verified, notes }, ... } }.
app.put('/api/admin/listings/:id/trust', requireAdmin, function (req, res) {
  const id = Number(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid listing id' });
  const v = db.prepare('SELECT id FROM vehicles WHERE id = ?').get(id);
  if (!v) return res.status(404).json({ error: 'Listing not found' });
  const factors = req.body && req.body.factors && typeof req.body.factors === 'object' ? req.body.factors : null;
  if (!factors) return res.status(400).json({ error: 'factors object is required' });
  const keys = Object.keys(factors);
  for (let i = 0; i < keys.length; i++) {
    if (!TRUST_FACTOR_MAP[keys[i]]) return res.status(400).json({ error: 'Unknown factor: ' + keys[i] });
  }
  const now = new Date().toISOString();
  const adminId = req.user.id;
  keys.forEach(function (key) {
    const f = factors[key] || {};
    const verified = !!f.verified;
    const notes = f.notes != null ? String(f.notes).trim().slice(0, 500) || null : null;
    const existing = db.prepare('SELECT * FROM vehicle_verifications WHERE vehicle_id = ? AND factor = ?').get(id, key);
    if (!existing) {
      db.prepare('INSERT INTO vehicle_verifications (vehicle_id, factor, verified, verified_by, verified_at, notes) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, key, verified ? 1 : 0, verified ? adminId : null, verified ? now : null, notes);
    } else if (verified && !Number(existing.verified)) {
      db.prepare('UPDATE vehicle_verifications SET verified = 1, verified_by = ?, verified_at = ?, notes = ?, cleared_reason = NULL, cleared_at = NULL WHERE vehicle_id = ? AND factor = ?')
        .run(adminId, now, notes, id, key);
    } else if (!verified && Number(existing.verified)) {
      // Manual un-verify by an admin: no "listing edited" notice for the dealer.
      db.prepare('UPDATE vehicle_verifications SET verified = 0, verified_by = NULL, verified_at = NULL, notes = ?, cleared_reason = NULL, cleared_at = NULL WHERE vehicle_id = ? AND factor = ?')
        .run(notes, id, key);
    } else {
      db.prepare('UPDATE vehicle_verifications SET notes = ? WHERE vehicle_id = ? AND factor = ?').run(notes, id, key);
    }
  });
  const score = recomputeTrustScore(id);
  console.log('Admin', req.user.email, 'set trust score of listing', id, 'to', score);
  return res.json({ trust: getTrustRecord(id, { admin: true }) });
});

// Admin: every active listing with its score, for the Trust page.
app.get('/api/admin/trust-scores', requireAdmin, function (req, res) {
  const rows = db
    .prepare(
      `SELECT v.*, d.id AS dealership_id, d.business_name AS dealer_name,
              (SELECT p.url FROM vehicle_photos p WHERE p.vehicle_id = v.id ORDER BY p.is_primary DESC, p.display_order ASC LIMIT 1) AS photo_url,
              (SELECT COUNT(*) FROM vehicle_photos p WHERE p.vehicle_id = v.id) AS photo_count,
              (SELECT COUNT(*) FROM vehicle_verifications vv WHERE vv.vehicle_id = v.id AND vv.verified = 1) AS verified_count,
              (SELECT MAX(vv.verified_at) FROM vehicle_verifications vv WHERE vv.vehicle_id = v.id AND vv.verified = 1) AS last_verified_at,
              (SELECT COUNT(*) FROM vehicle_verifications vv WHERE vv.vehicle_id = v.id AND vv.verified = 0 AND vv.cleared_at IS NOT NULL) AS cleared_count
       FROM vehicles v
       JOIN dealerships d ON d.id = v.dealership_id
       WHERE v.status = 'active'
       ORDER BY COALESCE(v.trust_score, 0) ASC, v.id DESC`
    )
    .all();
  const listings = rows.map(function (r) {
    const verifiedPoints = db.prepare('SELECT vv.factor FROM vehicle_verifications vv WHERE vv.vehicle_id = ? AND vv.verified = 1').all(r.id)
      .reduce(function (sum, x) { return sum + (TRUST_FACTOR_MAP[x.factor] ? TRUST_FACTOR_MAP[x.factor].points : 0); }, 0);
    const completeness = listingCompleteness(r, r.photo_count);
    const score = Math.min(100, verifiedPoints + completeness.points);
    return {
      id: r.id, title: vehicleTitle(r), status: r.status, dealership_id: r.dealership_id, dealer_name: r.dealer_name,
      photo_url: r.photo_url || null, photo_count: Number(r.photo_count) || 0,
      score: score, cached_score: Number(r.trust_score) || 0, tier: trustTier(score),
      verified_count: Number(r.verified_count) || 0, factor_count: TRUST_FACTORS.length, verified_points: verifiedPoints,
      completeness: completeness, last_verified_at: r.last_verified_at || null,
      cleared_count: Number(r.cleared_count) || 0,
      needs_inspection: (Number(r.verified_count) || 0) === 0
    };
  });
  res.set('Cache-Control', 'no-store');
  return res.json({
    listings: listings,
    factors: TRUST_FACTORS.map(function (f) { return { key: f.key, label: f.label, points: f.points }; }),
    counts: { total: listings.length, needs_inspection: listings.filter(function (l) { return l.needs_inspection; }).length }
  });
});

// Admin: Car Value settings + every active listing's rating, with exclude flags.
app.get('/api/admin/car-value', requireAdmin, function (req, res) {
  const rows = db
    .prepare(
      `SELECT v.id, v.year, v.make, v.model, v.trim, v.mileage, v.price, v.status,
              v.value_rating, v.value_pct, v.value_median, v.value_comparables, v.value_updated_at, COALESCE(v.value_excluded, 0) AS value_excluded,
              d.business_name AS dealer_name,
              (SELECT p.url FROM vehicle_photos p WHERE p.vehicle_id = v.id ORDER BY p.is_primary DESC, p.display_order ASC LIMIT 1) AS photo_url
       FROM vehicles v JOIN dealerships d ON d.id = v.dealership_id
       WHERE v.status = 'active' OR COALESCE(v.value_excluded, 0) = 1
       ORDER BY LOWER(v.make), LOWER(v.model), v.year DESC, v.id DESC`
    )
    .all();
  const counts = { total: 0, great: 0, good: 0, fair: 0, above: 0, none: 0, excluded: 0 };
  const listings = rows.map(function (r) {
    counts.total += 1;
    if (Number(r.value_excluded)) counts.excluded += 1;
    else if (r.value_rating) counts[r.value_rating] += 1;
    else counts.none += 1;
    return {
      id: r.id, title: vehicleTitle(r), status: r.status, dealer_name: r.dealer_name, photo_url: r.photo_url || null,
      make: r.make, model: r.model, year: r.year, mileage: Number(r.mileage) || 0, price: Number(r.price) || 0,
      rating: r.value_rating || null, label: r.value_rating ? CAR_VALUE_LABELS[r.value_rating] : null,
      pct: r.value_pct != null ? Number(r.value_pct) : null, median: r.value_median != null ? Number(r.value_median) : null,
      comparables: Number(r.value_comparables) || 0, excluded: !!Number(r.value_excluded), updated_at: r.value_updated_at || null
    };
  });
  res.set('Cache-Control', 'no-store');
  return res.json({ settings: carValueSettings, defaults: CAR_VALUE_DEFAULTS, limits: CAR_VALUE_LIMITS, labels: CAR_VALUE_LABELS, listings: listings, counts: counts });
});

app.put('/api/admin/car-value/settings', requireAdmin, function (req, res) {
  const result = validateCarValueSettings(req.body || {});
  if (result.error) return res.status(400).json({ error: result.error });
  saveCarValueSettings(result.settings);
  const summary = recomputeAllCarValues('settings changed by ' + req.user.email);
  return res.json({ settings: carValueSettings, recomputed: summary.recomputed, rated: summary.rated });
});

app.post('/api/admin/car-value/recompute', requireAdmin, function (req, res) {
  const summary = recomputeAllCarValues('manual by ' + req.user.email);
  return res.json({ recomputed: summary.recomputed, rated: summary.rated, settings: carValueSettings });
});

// Admin: exclude one listing from deal ratings (it gets no badge and is not used as a comparable).
app.patch('/api/admin/listings/:id/value-exclude', requireAdmin, function (req, res) {
  const id = Number(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid listing id' });
  const v = db.prepare('SELECT id, make, model FROM vehicles WHERE id = ?').get(id);
  if (!v) return res.status(404).json({ error: 'Listing not found' });
  const excluded = !!(req.body && req.body.excluded);
  db.prepare('UPDATE vehicles SET value_excluded = ? WHERE id = ?').run(excluded ? 1 : 0, id);
  recomputeCarValuesForModel(v.make, v.model);
  const row = db.prepare('SELECT id, value_rating, value_pct, value_median, value_comparables, COALESCE(value_excluded, 0) AS value_excluded FROM vehicles WHERE id = ?').get(id);
  console.log('Admin', req.user.email, (excluded ? 'excluded' : 'included'), 'listing', id, 'for car value ratings');
  return res.json({ id: row.id, excluded: !!Number(row.value_excluded), rating: row.value_rating || null, pct: row.value_pct, median: row.value_median, comparables: Number(row.value_comparables) || 0 });
});

// Public: active feature catalogue (dealer form chips, buyer filters).
app.get('/api/features', function (req, res) {
  res.set('Cache-Control', 'no-store');
  return res.json({ categories: FEATURE_CATEGORIES, features: listFeatures(false) });
});

// Admin: full catalogue with usage counts.
app.get('/api/admin/features', requireAdmin, function (req, res) {
  const rows = db
    .prepare('SELECT f.*, (SELECT COUNT(*) FROM vehicle_features vf WHERE vf.feature_id = f.id) AS vehicle_count FROM features f ORDER BY' + FEATURE_ORDER_SQL)
    .all()
    .map(function (r) { const m = mapFeatureRow(r); m.vehicle_count = Number(r.vehicle_count) || 0; return m; });
  res.set('Cache-Control', 'no-store');
  return res.json({ categories: FEATURE_CATEGORIES, features: rows });
});

function validateFeatureInput(body, partial) {
  const out = {};
  if (!partial || body.name != null) {
    const name = String(body.name == null ? '' : body.name).trim().replace(/\s+/g, ' ');
    if (!name || name.length > 60) return { error: 'Name is required (max 60 characters)' };
    out.name = name;
  }
  if (!partial || body.category != null) {
    const category = String(body.category == null ? '' : body.category).trim();
    if (FEATURE_CATEGORIES.indexOf(category) === -1) return { error: 'Category must be one of ' + FEATURE_CATEGORIES.join(', ') };
    out.category = category;
  }
  if (body.sort_order != null && body.sort_order !== '') {
    const so = Number(body.sort_order);
    if (!Number.isInteger(so) || so < 0 || so > 9999) return { error: 'Sort order must be a whole number between 0 and 9999' };
    out.sort_order = so;
  }
  if (body.active != null) out.active = body.active ? 1 : 0;
  return { values: out };
}

app.post('/api/admin/features', requireAdmin, function (req, res) {
  const v = validateFeatureInput(req.body || {}, false);
  if (v.error) return res.status(400).json({ error: v.error });
  if (db.prepare('SELECT id FROM features WHERE name = ? COLLATE NOCASE').get(v.values.name)) return res.status(409).json({ error: 'A feature with that name already exists' });
  let sortOrder = v.values.sort_order;
  if (sortOrder == null) {
    const max = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM features WHERE category = ?').get(v.values.category).m;
    sortOrder = Number(max) + 10;
  }
  const info = db.prepare('INSERT INTO features (name, category, active, sort_order, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(v.values.name, v.values.category, v.values.active == null ? 1 : v.values.active, sortOrder, new Date().toISOString());
  console.log('Admin', req.user.email, 'added feature', v.values.name, '(' + v.values.category + ')');
  const row = db.prepare('SELECT * FROM features WHERE id = ?').get(info.lastInsertRowid);
  return res.status(201).json({ feature: Object.assign(mapFeatureRow(row), { vehicle_count: 0 }) });
});

app.patch('/api/admin/features/:id', requireAdmin, function (req, res) {
  const id = Number(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid feature id' });
  const existing = db.prepare('SELECT * FROM features WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: 'Feature not found' });
  const v = validateFeatureInput(req.body || {}, true);
  if (v.error) return res.status(400).json({ error: v.error });
  const cols = Object.keys(v.values);
  if (!cols.length) return res.status(400).json({ error: 'Nothing to update' });
  if (v.values.name && db.prepare('SELECT id FROM features WHERE name = ? COLLATE NOCASE AND id != ?').get(v.values.name, id)) {
    return res.status(409).json({ error: 'A feature with that name already exists' });
  }
  const sets = cols.map(function (c) { return c + ' = ?'; });
  const vals = cols.map(function (c) { return v.values[c]; });
  vals.push(id);
  const upd = db.prepare('UPDATE features SET ' + sets.join(', ') + ' WHERE id = ?');
  upd.run.apply(upd, vals);
  console.log('Admin', req.user.email, 'updated feature', id, JSON.stringify(v.values));
  const row = db.prepare('SELECT f.*, (SELECT COUNT(*) FROM vehicle_features vf WHERE vf.feature_id = f.id) AS vehicle_count FROM features f WHERE f.id = ?').get(id);
  return res.json({ feature: Object.assign(mapFeatureRow(row), { vehicle_count: Number(row.vehicle_count) || 0 }) });
});

// Public: the whole catalog in one cached response (ETag so repeat loads are a 304).
app.get('/api/catalog', function (req, res) {
  const c = getPublicCatalog();
  const etag = 'W/"catalog-' + c.version + '"';
  res.set('ETag', etag);
  res.set('Cache-Control', 'no-cache');
  if (req.headers['if-none-match'] === etag) return res.status(304).end();
  return res.json(c);
});

function catalogNameInput(raw, max) {
  const name = String(raw == null ? '' : raw).trim().replace(/\s+/g, ' ');
  if (!name || name.length > (max || 60)) return null;
  return name;
}
function catalogSortInput(raw) {
  if (raw == null || raw === '') return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= 99999 ? n : null;
}
function catalogUrlInput(raw) {
  if (raw == null) return undefined;
  const s = String(raw).trim();
  if (!s) return null;
  if (!/^https?:\/\/[^\s]+$/i.test(s) || s.length > 500) return false;
  return s;
}

// Admin: everything, including inactive rows and usage counts.
app.get('/api/admin/catalog', requireAdmin, function (req, res) {
  const makes = db.prepare(
    'SELECT m.*, (SELECT COUNT(*) FROM vehicles v WHERE LOWER(TRIM(v.make)) = LOWER(m.name)) AS listing_count FROM catalog_makes m ORDER BY m.sort_order, m.name COLLATE NOCASE'
  ).all();
  const models = db.prepare(
    'SELECT md.*, (SELECT COUNT(*) FROM vehicles v JOIN catalog_makes m ON m.id = md.make_id WHERE LOWER(TRIM(v.make)) = LOWER(m.name) AND LOWER(TRIM(v.model)) = LOWER(md.name)) AS listing_count FROM catalog_models md ORDER BY md.make_id, md.sort_order, md.name COLLATE NOCASE'
  ).all();
  const byMake = {};
  models.forEach(function (m) {
    (byMake[m.make_id] = byMake[m.make_id] || []).push({ id: m.id, name: m.name, active: !!Number(m.active), sort_order: Number(m.sort_order) || 0, listing_count: Number(m.listing_count) || 0 });
  });
  const governorates = db.prepare(
    'SELECT g.*, (SELECT COUNT(*) FROM dealerships d WHERE LOWER(TRIM(COALESCE(d.governorate, d.city))) = LOWER(g.name)) AS dealer_count FROM governorates g ORDER BY g.sort_order, g.name COLLATE NOCASE'
  ).all();
  res.set('Cache-Control', 'no-store');
  return res.json({
    makes: makes.map(function (m) {
      return { id: m.id, name: m.name, short_name: m.short_name || null, logo_url: m.logo_url || null, active: !!Number(m.active), sort_order: Number(m.sort_order) || 0, listing_count: Number(m.listing_count) || 0, models: byMake[m.id] || [] };
    }),
    governorates: governorates.map(function (g) {
      return { id: g.id, name: g.name, name_ar: g.name_ar || null, active: !!Number(g.active), featured: !!Number(g.featured), sort_order: Number(g.sort_order) || 0, dealer_count: Number(g.dealer_count) || 0 };
    }),
    search: searchSettings,
    defaults: SEARCH_SETTINGS_DEFAULTS
  });
});

app.post('/api/admin/catalog/makes', requireAdmin, function (req, res) {
  const b = req.body || {};
  const name = catalogNameInput(b.name, 60);
  if (!name) return res.status(400).json({ error: 'Name is required (max 60 characters)' });
  if (db.prepare('SELECT id FROM catalog_makes WHERE name = ?').get(name)) return res.status(409).json({ error: 'A make with that name already exists' });
  const logo = catalogUrlInput(b.logo_url);
  if (logo === false) return res.status(400).json({ error: 'Logo must be an http(s) URL' });
  const so = catalogSortInput(b.sort_order);
  if (so === null) return res.status(400).json({ error: 'Sort order must be a whole number' });
  const sortOrder = so === undefined ? Number(db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM catalog_makes').get().m) + 10 : so;
  const shortName = b.short_name != null && String(b.short_name).trim() ? String(b.short_name).trim().slice(0, 40) : null;
  const info = db.prepare('INSERT INTO catalog_makes (name, short_name, logo_url, active, sort_order, created_at) VALUES (?, ?, ?, 1, ?, ?)')
    .run(name, shortName, logo || null, sortOrder, new Date().toISOString());
  invalidateCatalog();
  console.log('Admin', req.user.email, 'added make', name);
  return res.status(201).json({ make: { id: info.lastInsertRowid, name: name, short_name: shortName, logo_url: logo || null, active: true, sort_order: sortOrder, listing_count: 0, models: [] } });
});

app.patch('/api/admin/catalog/makes/:id', requireAdmin, function (req, res) {
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT * FROM catalog_makes WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: 'Make not found' });
  const b = req.body || {};
  const sets = [];
  const vals = [];
  if (b.name != null) {
    const name = catalogNameInput(b.name, 60);
    if (!name) return res.status(400).json({ error: 'Name is required (max 60 characters)' });
    if (db.prepare('SELECT id FROM catalog_makes WHERE name = ? AND id != ?').get(name, id)) return res.status(409).json({ error: 'A make with that name already exists' });
    sets.push('name = ?'); vals.push(name);
  }
  if (b.short_name !== undefined) { const sn = b.short_name == null ? '' : String(b.short_name).trim(); sets.push('short_name = ?'); vals.push(sn ? sn.slice(0, 40) : null); }
  if (b.logo_url !== undefined) {
    const logo = catalogUrlInput(b.logo_url);
    if (logo === false) return res.status(400).json({ error: 'Logo must be an http(s) URL' });
    sets.push('logo_url = ?'); vals.push(logo || null);
  }
  if (b.active != null) { sets.push('active = ?'); vals.push(b.active ? 1 : 0); }
  if (b.sort_order !== undefined) { const so = catalogSortInput(b.sort_order); if (so === null) return res.status(400).json({ error: 'Sort order must be a whole number' }); if (so !== undefined) { sets.push('sort_order = ?'); vals.push(so); } }
  if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });
  vals.push(id);
  const upd = db.prepare('UPDATE catalog_makes SET ' + sets.join(', ') + ' WHERE id = ?');
  upd.run.apply(upd, vals);
  // Renaming keeps existing listings attached to the make.
  if (b.name != null && String(b.name).trim() !== existing.name) {
    const r = db.prepare('UPDATE vehicles SET make = ? WHERE LOWER(TRIM(make)) = LOWER(?)').run(String(b.name).trim().replace(/\s+/g, ' '), existing.name);
    console.log('Admin', req.user.email, 'renamed make', existing.name, '->', b.name, '(' + r.changes + ' listings updated)');
  }
  invalidateCatalog();
  const row = db.prepare('SELECT * FROM catalog_makes WHERE id = ?').get(id);
  return res.json({ make: { id: row.id, name: row.name, short_name: row.short_name || null, logo_url: row.logo_url || null, active: !!Number(row.active), sort_order: Number(row.sort_order) || 0 } });
});

app.post('/api/admin/catalog/makes/:id/models', requireAdmin, function (req, res) {
  const makeId = Number(req.params.id);
  const make = db.prepare('SELECT * FROM catalog_makes WHERE id = ?').get(makeId);
  if (!make) return res.status(404).json({ error: 'Make not found' });
  const b = req.body || {};
  const name = catalogNameInput(b.name, 60);
  if (!name) return res.status(400).json({ error: 'Name is required (max 60 characters)' });
  if (db.prepare('SELECT id FROM catalog_models WHERE make_id = ? AND name = ?').get(makeId, name)) return res.status(409).json({ error: 'That model already exists for this make' });
  const so = catalogSortInput(b.sort_order);
  if (so === null) return res.status(400).json({ error: 'Sort order must be a whole number' });
  const sortOrder = so === undefined ? Number(db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM catalog_models WHERE make_id = ?').get(makeId).m) + 10 : so;
  const info = db.prepare('INSERT INTO catalog_models (make_id, name, active, sort_order, created_at) VALUES (?, ?, 1, ?, ?)').run(makeId, name, sortOrder, new Date().toISOString());
  invalidateCatalog();
  console.log('Admin', req.user.email, 'added model', make.name, name);
  return res.status(201).json({ model: { id: info.lastInsertRowid, make_id: makeId, name: name, active: true, sort_order: sortOrder, listing_count: 0 } });
});

app.patch('/api/admin/catalog/models/:id', requireAdmin, function (req, res) {
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT md.*, m.name AS make_name FROM catalog_models md JOIN catalog_makes m ON m.id = md.make_id WHERE md.id = ?').get(id);
  if (!existing) return res.status(404).json({ error: 'Model not found' });
  const b = req.body || {};
  const sets = [];
  const vals = [];
  if (b.name != null) {
    const name = catalogNameInput(b.name, 60);
    if (!name) return res.status(400).json({ error: 'Name is required (max 60 characters)' });
    if (db.prepare('SELECT id FROM catalog_models WHERE make_id = ? AND name = ? AND id != ?').get(existing.make_id, name, id)) return res.status(409).json({ error: 'That model already exists for this make' });
    sets.push('name = ?'); vals.push(name);
  }
  if (b.active != null) { sets.push('active = ?'); vals.push(b.active ? 1 : 0); }
  if (b.sort_order !== undefined) { const so = catalogSortInput(b.sort_order); if (so === null) return res.status(400).json({ error: 'Sort order must be a whole number' }); if (so !== undefined) { sets.push('sort_order = ?'); vals.push(so); } }
  if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });
  vals.push(id);
  const upd = db.prepare('UPDATE catalog_models SET ' + sets.join(', ') + ' WHERE id = ?');
  upd.run.apply(upd, vals);
  if (b.name != null && String(b.name).trim() !== existing.name) {
    const r = db.prepare('UPDATE vehicles SET model = ? WHERE LOWER(TRIM(make)) = LOWER(?) AND LOWER(TRIM(model)) = LOWER(?)').run(String(b.name).trim().replace(/\s+/g, ' '), existing.make_name, existing.name);
    console.log('Admin', req.user.email, 'renamed model', existing.make_name, existing.name, '->', b.name, '(' + r.changes + ' listings updated)');
  }
  invalidateCatalog();
  const row = db.prepare('SELECT * FROM catalog_models WHERE id = ?').get(id);
  return res.json({ model: { id: row.id, make_id: row.make_id, name: row.name, active: !!Number(row.active), sort_order: Number(row.sort_order) || 0 } });
});

app.post('/api/admin/catalog/governorates', requireAdmin, function (req, res) {
  const b = req.body || {};
  const name = catalogNameInput(b.name, 60);
  if (!name) return res.status(400).json({ error: 'Name is required (max 60 characters)' });
  if (db.prepare('SELECT id FROM governorates WHERE name = ?').get(name)) return res.status(409).json({ error: 'That governorate already exists' });
  const so = catalogSortInput(b.sort_order);
  if (so === null) return res.status(400).json({ error: 'Sort order must be a whole number' });
  const sortOrder = so === undefined ? Number(db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM governorates').get().m) + 10 : so;
  const nameAr = b.name_ar != null && String(b.name_ar).trim() ? String(b.name_ar).trim().slice(0, 60) : null;
  const info = db.prepare('INSERT INTO governorates (name, name_ar, active, featured, sort_order, created_at) VALUES (?, ?, 1, ?, ?, ?)')
    .run(name, nameAr, b.featured == null ? 1 : (b.featured ? 1 : 0), sortOrder, new Date().toISOString());
  invalidateCatalog();
  console.log('Admin', req.user.email, 'added governorate', name);
  return res.status(201).json({ governorate: { id: info.lastInsertRowid, name: name, name_ar: nameAr, active: true, featured: b.featured == null ? true : !!b.featured, sort_order: sortOrder, dealer_count: 0 } });
});

app.patch('/api/admin/catalog/governorates/:id', requireAdmin, function (req, res) {
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT * FROM governorates WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: 'Governorate not found' });
  const b = req.body || {};
  const sets = [];
  const vals = [];
  if (b.name != null) {
    const name = catalogNameInput(b.name, 60);
    if (!name) return res.status(400).json({ error: 'Name is required (max 60 characters)' });
    if (db.prepare('SELECT id FROM governorates WHERE name = ? AND id != ?').get(name, id)) return res.status(409).json({ error: 'That governorate already exists' });
    sets.push('name = ?'); vals.push(name);
  }
  if (b.name_ar !== undefined) { const ar = b.name_ar == null ? '' : String(b.name_ar).trim(); sets.push('name_ar = ?'); vals.push(ar ? ar.slice(0, 60) : null); }
  if (b.active != null) { sets.push('active = ?'); vals.push(b.active ? 1 : 0); }
  if (b.featured != null) { sets.push('featured = ?'); vals.push(b.featured ? 1 : 0); }
  if (b.sort_order !== undefined) { const so = catalogSortInput(b.sort_order); if (so === null) return res.status(400).json({ error: 'Sort order must be a whole number' }); if (so !== undefined) { sets.push('sort_order = ?'); vals.push(so); } }
  if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });
  vals.push(id);
  const upd = db.prepare('UPDATE governorates SET ' + sets.join(', ') + ' WHERE id = ?');
  upd.run.apply(upd, vals);
  if (b.name != null && String(b.name).trim() !== existing.name) {
    const newName = String(b.name).trim().replace(/\s+/g, ' ');
    const r1 = db.prepare('UPDATE dealerships SET governorate = ? WHERE LOWER(TRIM(governorate)) = LOWER(?)').run(newName, existing.name);
    const r2 = db.prepare('UPDATE dealerships SET city = ? WHERE LOWER(TRIM(city)) = LOWER(?)').run(newName, existing.name);
    console.log('Admin', req.user.email, 'renamed governorate', existing.name, '->', newName, '(' + (r1.changes + r2.changes) + ' dealership rows updated)');
  }
  invalidateCatalog();
  const row = db.prepare('SELECT * FROM governorates WHERE id = ?').get(id);
  return res.json({ governorate: { id: row.id, name: row.name, name_ar: row.name_ar || null, active: !!Number(row.active), featured: !!Number(row.featured), sort_order: Number(row.sort_order) || 0 } });
});

app.put('/api/admin/catalog/search', requireAdmin, function (req, res) {
  const v = validateSearchSettings(req.body || {});
  if (v.error) return res.status(400).json({ error: v.error });
  saveSearchSettings(v.settings);
  console.log('Admin', req.user.email, 'updated search settings');
  return res.json({ search: searchSettings });
});

app.get('/api/admin/dashboard', requireAdmin, function (req, res) {
  const DAY = 24 * 60 * 60 * 1000;
  const now = new Date();
  const nowIso = now.toISOString();
  const since30 = new Date(now.getTime() - 30 * DAY).toISOString();
  const since60 = new Date(now.getTime() - 60 * DAY).toISOString();
  const since56 = new Date(now.getTime() - 56 * DAY).toISOString();
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();

  function count(sql, params) {
    const st = db.prepare(sql);
    const row = st.get.apply(st, params || []);
    return row && row.n != null ? Number(row.n) : 0;
  }
  // Count rows of a base query in the last 30 days and the 30 days before that.
  function windowed(base, col) {
    const cur = count(base + ' AND datetime(' + col + ') >= datetime(?)', [since30]);
    const prev = count(base + ' AND datetime(' + col + ') >= datetime(?) AND datetime(' + col + ') < datetime(?)', [since60, since30]);
    let pct = null;
    if (prev > 0) pct = Math.round(((cur - prev) / prev) * 100);
    return { current: cur, previous: prev, trend_pct: pct };
  }
  // Parse either timestamp flavour as UTC.
  function parseTs(t) {
    if (!t) return null;
    let s = String(t);
    if (s.indexOf('T') === -1) s = s.replace(' ', 'T');
    if (!/[zZ]|[+-]\d\d:\d\d$/.test(s)) s += 'Z';
    const d = new Date(s);
    return isNaN(d.getTime()) ? null : d;
  }
  // Bucket timestamps into 8 weekly columns ending today (oldest first).
  function weekly(rows, pick) {
    const weeks = [];
    for (let i = 7; i >= 0; i--) {
      const end = new Date(now.getTime() - i * 7 * DAY);
      const start = new Date(end.getTime() - 7 * DAY);
      weeks.push({ start: start.toISOString(), end: end.toISOString(), label: start.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }), count: 0, extra: {} });
    }
    rows.forEach(function (r) {
      const d = parseTs(r.t);
      if (!d) return;
      const idx = 7 - Math.floor((now.getTime() - d.getTime()) / (7 * DAY));
      if (idx < 0 || idx > 7) return;
      weeks[idx].count += 1;
      if (pick) { const k = pick(r); weeks[idx].extra[k] = (weeks[idx].extra[k] || 0) + 1; }
    });
    return weeks;
  }

  // ---- totals ----
  const dealerRows = db.prepare('SELECT status, COALESCE(suspended, 0) AS suspended, COUNT(*) AS n FROM dealerships GROUP BY status, COALESCE(suspended, 0)').all();
  const dealers = { approved: 0, pending: 0, suspended: 0, rejected: 0, total: 0 };
  dealerRows.forEach(function (r) {
    const n = Number(r.n) || 0;
    if (r.status === 'pending') dealers.pending += n;
    else if (r.status === 'rejected') dealers.rejected += n;
    else if (r.status === 'approved') { if (Number(r.suspended)) dealers.suspended += n; else dealers.approved += n; }
  });
  dealers.total = dealers.approved + dealers.pending + dealers.suspended;

  const buyers = {
    total: count("SELECT COUNT(*) AS n FROM users WHERE role = 'buyer'"),
    suspended: count("SELECT COUNT(*) AS n FROM users WHERE role = 'buyer' AND COALESCE(suspended, 0) = 1")
  };
  const listings = {
    active: count("SELECT COUNT(*) AS n FROM vehicles WHERE status = 'active'"),
    total: count("SELECT COUNT(*) AS n FROM vehicles WHERE status != 'draft'"),
    paused: count("SELECT COUNT(*) AS n FROM vehicles WHERE status = 'paused'"),
    drafts: count("SELECT COUNT(*) AS n FROM vehicles WHERE status = 'draft'")
  };
  const sold = {
    all_time: count("SELECT COUNT(*) AS n FROM vehicles WHERE status = 'sold'"),
    this_month: count("SELECT COUNT(*) AS n FROM vehicles WHERE status = 'sold' AND datetime(COALESCE(sold_at, updated_at, created_at)) >= datetime(?)", [monthStart])
  };

  // ---- activity (30d vs previous 30d) ----
  const activity = {
    new_dealers: windowed('SELECT COUNT(*) AS n FROM dealerships WHERE 1 = 1', 'created_at'),
    new_buyers: windowed("SELECT COUNT(*) AS n FROM users WHERE role = 'buyer'", 'created_at'),
    new_listings: windowed("SELECT COUNT(*) AS n FROM vehicles WHERE status != 'draft'", 'COALESCE(published_at, created_at)'),
    messages: windowed('SELECT COUNT(*) AS n FROM messages WHERE 1 = 1', 'created_at'),
    engagements: windowed('SELECT COUNT(*) AS n FROM engagement_events WHERE 1 = 1', 'created_at'),
    // Views are a running counter on each vehicle with no per-view timestamps, so only an
    // all-time total is available; the client labels it accordingly.
    views: { all_time: count('SELECT COALESCE(SUM(views), 0) AS n FROM vehicles') }
  };

  // ---- weekly charts (8 weeks) ----
  const listingWeeks = weekly(
    db.prepare("SELECT COALESCE(published_at, created_at) AS t FROM vehicles WHERE status != 'draft' AND datetime(COALESCE(published_at, created_at)) >= datetime(?)").all(since56)
  );
  const userWeeks = weekly(
    db.prepare("SELECT created_at AS t, role FROM users WHERE role IN ('buyer', 'dealer') AND datetime(created_at) >= datetime(?)").all(since56),
    function (r) { return r.role; }
  );

  // ---- lists ----
  const recentListings = db
    .prepare(
      `SELECT v.id, v.year, v.make, v.model, v.trim, v.status, v.price,
              COALESCE(v.published_at, v.created_at) AS t,
              d.id AS dealership_id, d.business_name,
              (SELECT p.url FROM vehicle_photos p WHERE p.vehicle_id = v.id ORDER BY p.is_primary DESC, p.display_order ASC LIMIT 1) AS photo
       FROM vehicles v
       JOIN dealerships d ON d.id = v.dealership_id
       WHERE v.status != 'draft'
       ORDER BY datetime(COALESCE(v.published_at, v.created_at)) DESC, v.id DESC
       LIMIT 5`
    )
    .all()
    .map(function (r) {
      return {
        id: r.id, year: r.year, make: r.make, model: r.model, trim: r.trim, status: r.status, price: r.price,
        created_at: r.t, dealership_id: r.dealership_id, dealer_name: r.business_name, photo_url: r.photo || null
      };
    });

  const newestDealers = db
    .prepare(
      `SELECT d.id, d.business_name, COALESCE(d.governorate, d.city) AS governorate, d.created_at, d.approved_at,
              COALESCE(d.suspended, 0) AS suspended, d.plan AS plan, u.email,
              (SELECT COUNT(*) FROM vehicles v WHERE v.dealership_id = d.id AND v.status = 'active') AS active_listings
       FROM dealerships d
       JOIN users u ON u.id = d.user_id
       WHERE d.status = 'approved'
       ORDER BY datetime(COALESCE(d.approved_at, d.created_at)) DESC, d.id DESC
       LIMIT 5`
    )
    .all()
    .map(function (r) {
      return {
        id: r.id, business_name: r.business_name, governorate: r.governorate || null, email: r.email,
        created_at: r.created_at, approved_at: r.approved_at, suspended: !!Number(r.suspended),
        plan: r.plan || 'basic', active_listings: Number(r.active_listings) || 0
      };
    });

  const pendingApplications = db
    .prepare(
      `SELECT d.id, d.business_name, d.license_number, d.phone, COALESCE(d.governorate, d.city) AS governorate,
              d.created_at, u.email, u.full_name, u.email_verified
       FROM dealerships d
       JOIN users u ON u.id = d.user_id
       WHERE d.status = 'pending'
       ORDER BY datetime(d.created_at) ASC, d.id ASC
       LIMIT 5`
    )
    .all()
    .map(function (r) {
      return {
        id: r.id, business_name: r.business_name, license_number: r.license_number, phone: r.phone,
        governorate: r.governorate || null, created_at: r.created_at, email: r.email, full_name: r.full_name,
        email_verified: !!Number(r.email_verified)
      };
    });

  res.set('Cache-Control', 'no-store');
  // Vehicle history waitlist (report.html "notify me"): total sign-ups and the last 7 days.
  const historyWaitlist = {
    total: db.prepare('SELECT COUNT(*) AS n FROM history_waitlist').get().n,
    people: db.prepare('SELECT COUNT(DISTINCT email) AS n FROM history_waitlist').get().n,
    last7: db.prepare('SELECT COUNT(*) AS n FROM history_waitlist WHERE created_at >= ?').get(new Date(Date.now() - 7 * DAY).toISOString()).n
  };
  const openReports = db.prepare("SELECT COUNT(*) AS n FROM listing_reports WHERE status = 'open'").get().n;
  return res.json({
    generated_at: nowIso,
    totals: { dealers: dealers, buyers: buyers, listings: listings, sold: sold, pending_applications: dealers.pending },
    activity: activity,
    charts: { listings_per_week: listingWeeks, users_per_week: userWeeks },
    recent_listings: recentListings,
    newest_dealers: newestDealers,
    pending_applications: pendingApplications,
    history_waitlist: historyWaitlist,
    open_reports: openReports
  });
});

const { MAKES, getModelsForMake } = require('./lib/car-data');
const { applyDraftPatchFromBody, validateForPublish, currentYear } = require('./lib/vehicle-fields');

// Record a buyer engagement click. Public, fire-and-forget from the client; always 204.
app.post('/api/engagement', function (req, res) {
  const body = req.body || {};
  const type = String(body.event_type || '').trim().toLowerCase();
  if (!ENGAGEMENT_TYPES[type]) return res.status(400).json({ error: 'Invalid event_type' });

  let vehicleId = body.vehicle_id != null && body.vehicle_id !== '' ? Number(body.vehicle_id) : null;
  let dealershipId = body.dealership_id != null && body.dealership_id !== '' ? Number(body.dealership_id) : null;
  // promoted: the click came from a promoted placement (or after one in the same visit). Only stored when the
  // listing really is promoted right now, so "extra clicks from your promotion" can't be inflated.
  let promoted = 0;
  if (vehicleId != null) {
    if (!Number.isInteger(vehicleId)) return res.status(400).json({ error: 'Invalid vehicle_id' });
    const v = db.prepare('SELECT v.id, v.dealership_id, ' + PROMO_ACTIVE_SQL + ' AS promo_live FROM vehicles v WHERE v.id = ?').get(vehicleId);
    if (!v) return res.status(404).json({ error: 'Vehicle not found' });
    dealershipId = v.dealership_id;
    promoted = body.promoted === true && Number(v.promo_live) ? 1 : 0;
  } else if (dealershipId != null) {
    if (!Number.isInteger(dealershipId)) return res.status(400).json({ error: 'Invalid dealership_id' });
    const d = db.prepare('SELECT id FROM dealerships WHERE id = ?').get(dealershipId);
    if (!d) return res.status(404).json({ error: 'Dealership not found' });
  } else {
    return res.status(400).json({ error: 'vehicle_id or dealership_id is required' });
  }

  if (!engagementAllowed(req.ip || 'unknown')) return res.status(204).end();
  db.prepare('INSERT INTO engagement_events (vehicle_id, dealership_id, event_type, created_at, promoted) VALUES (?, ?, ?, ?, ?)')
    .run(vehicleId, dealershipId, type, new Date().toISOString(), promoted);
  return res.status(204).end();
});

// Deprecated: NHTSA VIN decode removed (MENA market uses make/model/year)
app.get('/api/vin/:vin', function (req, res) {
  return res.status(410).json({
    error: 'VIN decode is no longer available. Use make/model/year instead.'
  });
});

app.get('/api/car-data/makes', function (req, res) {
  return res.json({ makes: getPublicCatalog().makes.map(function (m) { return m.name; }) });
});

app.get('/api/car-data/models', function (req, res) {
  const make = String(req.query.make || '').trim();
  if (!make) {
    return res.status(400).json({ error: 'make query parameter is required' });
  }
  const catalogMake = catalogFindMake(make);
  return res.json({ models: catalogMake ? catalogMake.models.map(function (x) { return x.name; }) : [] });
});

app.get('/api/brands', function (req, res) {
  const rows = db.prepare(
    "SELECT v.make AS make, COUNT(*) AS count FROM vehicles v INNER JOIN dealerships d ON d.id = v.dealership_id" +
    " WHERE v.status = 'active' AND d.status = 'approved' AND COALESCE(d.suspended, 0) = 0" +
    ' GROUP BY v.make ORDER BY count DESC'
  ).all();
  return res.json({ brands: rows });
});

const PUBLIC_CARS_SORT = {
  newest: 'COALESCE(v.published_at, v.created_at) DESC, v.id DESC',
  price_asc: 'v.price ASC, v.id DESC',
  price_desc: 'v.price DESC, v.id DESC',
  mileage_asc: 'v.mileage ASC, v.id DESC',
  year_desc: 'v.year DESC, COALESCE(v.published_at, v.created_at) DESC, v.id DESC'
};

const PUBLIC_CARS_TRANSMISSIONS = {
  Automatic: true,
  Manual: true,
  CVT: true,
  'Semi-Automatic': true
};

const PUBLIC_CARS_FROM_SQL = `
  FROM vehicles v
  INNER JOIN dealerships d ON d.id = v.dealership_id`;

const PUBLIC_CARS_BASE_WHERE = "v.status = 'active' AND d.status = 'approved' AND COALESCE(d.suspended, 0) = 0";

function parseCsvQueryParam(value) {
  if (value == null || String(value).trim() === '') return [];
  return String(value)
    .split(',')
    .map(function (s) {
      return s.trim();
    })
    .filter(Boolean);
}

function parseOptionalNumber(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return isNaN(n) ? null : n;
}

function swapIfInverted(minVal, maxVal) {
  if (minVal != null && maxVal != null && minVal > maxVal) {
    return { min: maxVal, max: minVal };
  }
  return { min: minVal, max: maxVal };
}

function buildPublicCarsFilter(query) {
  const whereParts = [PUBLIC_CARS_BASE_WHERE];
  const params = [];

  const makes = parseCsvQueryParam(query.make);
  const bodyTypes = parseCsvQueryParam(query.body_type);
  const cities = parseCsvQueryParam(query.city);
  const fuelTypes = parseCsvQueryParam(query.fuel_type);

  if (makes.length) {
    whereParts.push('v.make IN (' + makes.map(function () { return '?'; }).join(', ') + ')');
    params.push.apply(params, makes);
  }

  const model = String(query.model || '').trim();
  if (model && makes.length === 1) {
    whereParts.push('v.model = ?');
    params.push(model);
  }

  if (bodyTypes.length) {
    whereParts.push('v.body_type IN (' + bodyTypes.map(function () { return '?'; }).join(', ') + ')');
    params.push.apply(params, bodyTypes);
  }

  if (cities.length) {
    whereParts.push('d.city IN (' + cities.map(function () { return '?'; }).join(', ') + ')');
    params.push.apply(params, cities);
  }

  // governorate is treated as an alias for city: a chosen governorate may live in
  // either d.governorate or d.city depending on how the dealer signed up.
  const governorates = parseCsvQueryParam(query.governorate);
  if (governorates.length) {
    const placeholders = governorates.map(function () { return '?'; }).join(', ');
    whereParts.push('(d.governorate IN (' + placeholders + ') OR d.city IN (' + placeholders + '))');
    params.push.apply(params, governorates);
    params.push.apply(params, governorates);
  }

  if (fuelTypes.length) {
    whereParts.push('v.fuel_type IN (' + fuelTypes.map(function () { return '?'; }).join(', ') + ')');
    params.push.apply(params, fuelTypes);
  }

  const conditions = parseCsvQueryParam(query.condition)
    .map(function (c) { return String(c).toLowerCase(); })
    .filter(function (c) { return c === 'new' || c === 'used'; });
  if (conditions.length) {
    whereParts.push("COALESCE(v.car_condition, 'used') IN (" + conditions.map(function () { return '?'; }).join(', ') + ')');
    params.push.apply(params, conditions);
  }

  const featureIds = parseFeatureIdList(query.features);
  if (featureIds.length) {
    whereParts.push('(SELECT COUNT(*) FROM vehicle_features vf WHERE vf.vehicle_id = v.id AND vf.feature_id IN (' + featureIds.map(function () { return '?'; }).join(', ') + ')) = ?');
    params.push.apply(params, featureIds);
    params.push(featureIds.length);
  }

  const transmission = String(query.transmission || '').trim();
  if (transmission && PUBLIC_CARS_TRANSMISSIONS[transmission]) {
    whereParts.push('v.transmission = ?');
    params.push(transmission);
  }

  let minPrice = parseOptionalNumber(query.min_price);
  let maxPrice = parseOptionalNumber(query.max_price);
  const priceBounds = swapIfInverted(minPrice, maxPrice);
  minPrice = priceBounds.min;
  maxPrice = priceBounds.max;
  if (minPrice != null) {
    whereParts.push('v.price >= ?');
    params.push(Math.round(minPrice * 100));
  }
  if (maxPrice != null) {
    whereParts.push('v.price <= ?');
    params.push(Math.round(maxPrice * 100));
  }

  let minYear = parseOptionalNumber(query.min_year);
  let maxYear = parseOptionalNumber(query.max_year);
  const yearBounds = swapIfInverted(minYear, maxYear);
  minYear = yearBounds.min;
  maxYear = yearBounds.max;
  if (minYear != null) {
    whereParts.push('v.year >= ?');
    params.push(Math.round(minYear));
  }
  if (maxYear != null) {
    whereParts.push('v.year <= ?');
    params.push(Math.round(maxYear));
  }

  let minMileage = parseOptionalNumber(query.min_mileage);
  let maxMileage = parseOptionalNumber(query.max_mileage);
  const mileageBounds = swapIfInverted(minMileage, maxMileage);
  minMileage = mileageBounds.min;
  maxMileage = mileageBounds.max;
  if (minMileage != null) {
    whereParts.push('v.mileage >= ?');
    params.push(Math.round(minMileage));
  }
  if (maxMileage != null) {
    whereParts.push('v.mileage <= ?');
    params.push(Math.round(maxMileage));
  }

  const colors = parseCsvQueryParam(query.color);
  if (colors.length) {
    whereParts.push('LOWER(TRIM(v.exterior_color)) IN (' + colors.map(function () { return '?'; }).join(', ') + ')');
    params.push.apply(params, colors.map(function (c) { return c.toLowerCase(); }));
  }

  const minTrust = parseOptionalNumber(query.min_trust);
  if (minTrust != null && minTrust > 0) {
    whereParts.push('COALESCE(v.trust_score, 0) >= ?');
    params.push(Math.round(minTrust));
  }

  const q = String(query.q || '').trim();
  if (q) {
    const like = '%' + q.replace(/[%_]/g, function (ch) { return '\\' + ch; }) + '%';
    whereParts.push(
      "(v.make LIKE ? ESCAPE '\\' OR v.model LIKE ? ESCAPE '\\' OR v.trim LIKE ? ESCAPE '\\' OR v.description LIKE ? ESCAPE '\\')"
    );
    params.push(like, like, like, like);
  }

  return {
    whereSql: whereParts.join(' AND '),
    params: params
  };
}

function countPublicCars(query) {
  const filter = buildPublicCarsFilter(query);
  return db
    .prepare('SELECT COUNT(*) AS c ' + PUBLIC_CARS_FROM_SQL + ' WHERE ' + filter.whereSql)
    .get(...filter.params).c;
}

function mapPublicCarRow(row) {
  const governorate = row.dealer_governorate || row.dealer_city || null;
  return {
    id: row.id,
    year: row.year,
    make: row.make,
    model: row.model,
    trim: row.trim,
    mileage: row.mileage,
    price: row.price,
    body_type: row.body_type,
    transmission: row.transmission,
    fuel_type: row.fuel_type,
    condition: row.car_condition !== undefined ? (row.car_condition === 'new' ? 'new' : 'used') : undefined,
    exterior_color: row.exterior_color,
    primary_photo_url: row.primary_photo_url || null,
    photo_count: row.photo_count != null ? Number(row.photo_count) : undefined,
    photos: row.photo_urls != null ? String(row.photo_urls).split('\u001f').filter(Boolean) : undefined,
    feature_count: row.feature_count != null ? Number(row.feature_count) : undefined,
    features_preview: row.feature_count == null ? undefined : !row.feature_preview ? [] : String(row.feature_preview).split('\u001f').filter(Boolean),
    trust_score: row.trust_score != null ? Number(row.trust_score) : 0,
    car_value: carValuePublic(row),
    governorate: governorate,
    dealer_name: row.dealer_business_name || null,
    dealer: {
      id: row.dealer_id,
      business_name: row.dealer_business_name,
      city: row.dealer_city,
      state: row.dealer_state,
      governorate: governorate,
      whatsapp: row.dealer_whatsapp || null,
      phone: row.dealer_phone || null,
      logo_url: row.dealer_logo_url || null
    },
    published_at: row.published_at,
    promoted: row.is_promoted != null ? !!Number(row.is_promoted) : undefined,
    status: row.status || 'active'
  };
}

function groupedFilterOptions(columnExpr, notNullExpr) {
  return db
    .prepare(
      `SELECT ${columnExpr} AS name, COUNT(*) AS count
       ${PUBLIC_CARS_FROM_SQL}
       WHERE ${PUBLIC_CARS_BASE_WHERE}
         AND ${notNullExpr}
       GROUP BY ${columnExpr}
       ORDER BY count DESC, name ASC`
    )
    .all();
}

// ---- Saved Cars ----

app.get('/api/saved-cars', requireBuyer, function (req, res) {
  const buyerId = req.user.id;
  const rows = db.prepare('SELECT vehicle_id FROM saved_cars WHERE buyer_id = ?').all(buyerId);
  return res.json({ saved: rows.map(function (r) { return r.vehicle_id; }) });
});

app.get('/api/saved-cars/listings', requireBuyer, function (req, res) {
  const buyerId = req.user.id;
  const rows = db.prepare(
    'SELECT v.id, v.year, v.make, v.model, v.trim, v.mileage, v.price, v.body_type,' +
    '       v.transmission, v.fuel_type, v.car_condition, v.exterior_color, v.published_at, v.status,' +
    '       p.url AS primary_photo_url, COALESCE(v.trust_score, 0) AS trust_score, v.value_rating, v.value_pct, v.value_median, v.value_comparables,' +
    '       d.id AS dealer_id, d.business_name AS dealer_business_name,' +
    '       d.city AS dealer_city, d.state AS dealer_state' +
    ' ' + PUBLIC_CARS_FROM_SQL +
    ' LEFT JOIN vehicle_photos p ON p.vehicle_id = v.id AND p.is_primary = 1' +
    ' INNER JOIN saved_cars sc ON sc.vehicle_id = v.id AND sc.buyer_id = ?' +
    // Sold cars stay in the list (rendered with a Sold badge) so a saved car never silently vanishes.
    " WHERE d.status = 'approved' AND COALESCE(d.suspended, 0) = 0 AND v.status IN ('active', 'sold')" +
    ' ORDER BY sc.created_at DESC'
  ).all(buyerId);
  return res.json({ cars: rows.map(mapPublicCarRow) });
});

app.post('/api/saved-cars/:vehicleId', requireBuyer, function (req, res) {
  const buyerId = req.user.id;
  const vehicleId = parseInt(req.params.vehicleId, 10);
  if (!vehicleId) return res.status(400).json({ error: 'Invalid vehicle id' });
  try {
    db.prepare('INSERT OR IGNORE INTO saved_cars (buyer_id, vehicle_id) VALUES (?, ?)').run(buyerId, vehicleId);
    return res.json({ ok: true });
  } catch (e) {
    return res.status(500).json({ error: 'Could not save car' });
  }
});

app.delete('/api/saved-cars/:vehicleId', requireBuyer, function (req, res) {
  const buyerId = req.user.id;
  const vehicleId = parseInt(req.params.vehicleId, 10);
  if (!vehicleId) return res.status(400).json({ error: 'Invalid vehicle id' });
  db.prepare('DELETE FROM saved_cars WHERE buyer_id = ? AND vehicle_id = ?').run(buyerId, vehicleId);
  return res.json({ ok: true });
});

// ---- Dealer Public Profile ----
app.get('/api/dealers/:id/profile', function (req, res) {
  const dealerId = Number(req.params.id);
  if (!dealerId || !Number.isInteger(dealerId)) {
    return res.status(404).json({ error: 'Dealer not found' });
  }

  const dealer = db
    .prepare(
      `SELECT d.id, d.business_name, d.city, d.state, d.governorate, d.phone, d.whatsapp,
              d.logo_url, d.website, d.lat, d.lng, d.created_at,
              COUNT(v.id) AS total_listings
       FROM dealerships d
       LEFT JOIN vehicles v ON v.dealership_id = d.id AND v.status = 'active'
       WHERE d.id = ? AND d.status = 'approved' AND COALESCE(d.suspended, 0) = 0
       GROUP BY d.id`
    )
    .get(dealerId);

  if (!dealer) {
    return res.status(404).json({ error: 'Dealer not found' });
  }

  // Inventory page: 24 cards at a time (newest first), optionally only new / used. `counts` cover the whole
  // active inventory so the All / New / Used tabs are right before every page is loaded.
  const PAGE = 24;
  const offset = Math.max(0, Math.min(10000, parseInt(req.query.offset, 10) || 0));
  const condition = req.query.condition === 'new' || req.query.condition === 'used' ? req.query.condition : 'all';
  const condSql = condition === 'new' ? " AND v.car_condition = 'new'" : condition === 'used' ? " AND COALESCE(v.car_condition, '') != 'new'" : '';
  const countRow = db
    .prepare("SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN car_condition = 'new' THEN 1 ELSE 0 END), 0) AS new_count FROM vehicles WHERE dealership_id = ? AND status = 'active'")
    .get(dealerId);
  const counts = { all: Number(countRow.total) || 0, new: Number(countRow.new_count) || 0 };
  counts.used = counts.all - counts.new;

  const vehicleRows = db
    .prepare(
      `SELECT
        v.id, v.year, v.make, v.model, v.trim, v.mileage, v.price,
        v.body_type, v.transmission, v.fuel_type, v.car_condition, v.exterior_color,
        v.published_at,
        p.url AS primary_photo_url, COALESCE(v.trust_score, 0) AS trust_score, v.value_rating, v.value_pct, v.value_median, v.value_comparables,
        (SELECT COUNT(*) FROM vehicle_photos ph WHERE ph.vehicle_id = v.id) AS photo_count,
        d.id AS dealer_id,
        d.business_name AS dealer_business_name,
        d.city AS dealer_city,
        d.state AS dealer_state,
        d.governorate AS dealer_governorate,
        d.logo_url AS dealer_logo_url
       FROM vehicles v
       INNER JOIN dealerships d ON d.id = v.dealership_id
       LEFT JOIN vehicle_photos p ON p.vehicle_id = v.id AND p.is_primary = 1
       WHERE v.dealership_id = ? AND v.status = 'active' AND d.status = 'approved' AND COALESCE(d.suspended, 0) = 0${condSql}
       ORDER BY v.published_at DESC, v.id DESC
       LIMIT ? OFFSET ?`
    )
    .all(dealerId, PAGE, offset);
  const matching = condition === 'all' ? counts.all : counts[condition];

  const memberSince = dealer.created_at
    ? new Date(dealer.created_at).getFullYear()
    : null;

  return res.json({
    counts: counts,
    condition: condition,
    offset: offset,
    has_more: offset + vehicleRows.length < matching,
    dealer: {
      id: dealer.id,
      business_name: dealer.business_name,
      city: dealer.city,
      state: dealer.state,
      governorate: dealer.governorate || dealer.city || null,
      phone: dealer.phone,
      whatsapp: dealer.whatsapp || null,
      logo_url: dealer.logo_url || null,
      website: dealer.website || null,
      lat: dealer.lat != null ? dealer.lat : null,
      lng: dealer.lng != null ? dealer.lng : null,
      total_listings: dealer.total_listings,
      member_since: memberSince,
      created_at: dealer.created_at
    },
    vehicles: vehicleRows.map(mapPublicCarRow)
  });
});

function facetQuery(query, dropKeys) {
  const q = Object.assign({}, query);
  dropKeys.forEach(function (k) { delete q[k]; });
  return q;
}

// Grouped counts for one facet, filtered by every active filter except the facet's own keys.
function facetedFilterOptions(columnExpr, notNullExpr, query, dropKeys) {
  const f = buildPublicCarsFilter(facetQuery(query, dropKeys));
  return db
    .prepare(
      `SELECT ${columnExpr} AS name, COUNT(*) AS count
       ${PUBLIC_CARS_FROM_SQL}
       WHERE ${f.whereSql}
         AND ${notNullExpr}
       GROUP BY ${columnExpr}
       ORDER BY count DESC, name ASC`
    )
    .all(...f.params);
}

// Counts for admin quick-pick ranges (price in EGP / mileage in km) with the other filters applied.
function pickCounts(picks, column, scale, query, dropKeys) {
  const f = buildPublicCarsFilter(facetQuery(query, dropKeys));
  return (picks || []).map(function (pick) {
    const conds = [];
    const params = f.params.slice();
    if (pick.min != null) { conds.push(column + ' >= ?'); params.push(Math.round(Number(pick.min) * scale)); }
    if (pick.max != null) { conds.push(column + ' <= ?'); params.push(Math.round(Number(pick.max) * scale)); }
    const where = f.whereSql + (conds.length ? ' AND ' + conds.join(' AND ') : '');
    const count = db.prepare('SELECT COUNT(*) AS c ' + PUBLIC_CARS_FROM_SQL + ' WHERE ' + where).get(...params).c;
    return { label: pick.label, min: pick.min == null ? null : Number(pick.min), max: pick.max == null ? null : Number(pick.max), count: Number(count) || 0 };
  });
}

app.get('/api/cars/filter-options', function (req, res) {
  const q = req.query || {};
  const makes = facetedFilterOptions('v.make', "v.make IS NOT NULL AND TRIM(v.make) != ''", q, ['make', 'model']);
  const bodyTypes = facetedFilterOptions(
    'v.body_type',
    "v.body_type IS NOT NULL AND TRIM(v.body_type) != ''",
    q, ['body_type']
  );
  const cities = facetedFilterOptions('d.city', "d.city IS NOT NULL AND TRIM(d.city) != ''", q, ['city', 'governorate']);
  const transmissions = facetedFilterOptions(
    'v.transmission',
    "v.transmission IS NOT NULL AND TRIM(v.transmission) != ''",
    q, ['transmission']
  );
  const fuelTypes = facetedFilterOptions(
    'v.fuel_type',
    "v.fuel_type IS NOT NULL AND TRIM(v.fuel_type) != ''",
    q, ['fuel_type']
  );
  const conditions = facetedFilterOptions("COALESCE(v.car_condition, 'used')", '1 = 1', q, ['condition']);
  // Colors are free text from dealers ("Black" / "black"): group case-insensitively, display capitalised.
  const colors = facetedFilterOptions(
    'LOWER(TRIM(v.exterior_color))',
    "v.exterior_color IS NOT NULL AND TRIM(v.exterior_color) != ''",
    q, ['color']
  ).map(function (c) {
    const name = String(c.name || '');
    return { name: name.charAt(0).toUpperCase() + name.slice(1), count: c.count };
  });

  const ranges = db
    .prepare(
      `SELECT
        MIN(v.year) AS min_year,
        MAX(v.year) AS max_year,
        MIN(v.price) AS min_price,
        MAX(v.price) AS max_price,
        MIN(v.mileage) AS min_mileage,
        MAX(v.mileage) AS max_mileage
       ${PUBLIC_CARS_FROM_SQL}
       WHERE ${PUBLIC_CARS_BASE_WHERE}`
    )
    .get();

  const payload = {
    makes: makes,
    body_types: bodyTypes,
    cities: cities,
    transmissions: transmissions,
    fuel_types: fuelTypes,
    conditions: conditions,
    colors: colors,
    year_range: {
      min: ranges.min_year != null ? ranges.min_year : new Date().getFullYear() - 15,
      max: ranges.max_year != null ? ranges.max_year : new Date().getFullYear()
    },
    price_range: {
      min: ranges.min_price != null ? ranges.min_price : 0,
      max: ranges.max_price != null ? ranges.max_price : 0
    },
    mileage_range: {
      min: ranges.min_mileage != null ? ranges.min_mileage : 0,
      max: ranges.max_mileage != null ? ranges.max_mileage : 0
    },
    price_picks: pickCounts(searchSettings.price_picks, 'v.price', 100, q, ['min_price', 'max_price']),
    mileage_picks: pickCounts(searchSettings.mileage_picks, 'v.mileage', 1, q, ['min_mileage', 'max_mileage']),
    features: facetedFeatureCounts(q)
  };

  const makeParam = String(req.query.make || '').trim();
  if (makeParam) {
    payload.models = facetedFilterOptions('v.model', "v.model IS NOT NULL AND TRIM(v.model) != ''", q, ['model']);
  }

  res.set('Cache-Control', 'no-store');
  return res.json(payload);
});

// Per-feature counts among the cars matching the other filters (features facet ignores its own selection).
function facetedFeatureCounts(query) {
  const f = buildPublicCarsFilter(facetQuery(query, ['features']));
  return db
    .prepare(
      `SELECT vf.feature_id AS id, COUNT(*) AS count
       FROM vehicle_features vf
       WHERE vf.vehicle_id IN (SELECT v.id ${PUBLIC_CARS_FROM_SQL} WHERE ${f.whereSql})
       GROUP BY vf.feature_id`
    )
    .all(...f.params)
    .map(function (r) { return { id: Number(r.id), count: Number(r.count) || 0 }; });
}

// Live search suggestions: brands, models and top listings matching a partial word.
// Only active listings from approved, non-suspended dealers are considered.
app.get('/api/search-suggest', function (req, res) {
  const q = String(req.query.q || '').trim().toLowerCase();
  const empty = { q: q, makes: [], models: [], cars: [] };
  if (q.length < 2 || q.length > 60) return res.json(empty);
  const like = '%' + q.replace(/[%_\\]/g, function (ch) { return '\\' + ch; }) + '%';
  const where = PUBLIC_CARS_BASE_WHERE;

  const makes = db
    .prepare(
      'SELECT v.make AS name, COUNT(*) AS count ' + PUBLIC_CARS_FROM_SQL +
      " WHERE " + where + " AND v.make IS NOT NULL AND LOWER(v.make) LIKE ? ESCAPE '\\'" +
      ' GROUP BY v.make ORDER BY count DESC, name ASC LIMIT 3'
    )
    .all(like);

  const models = db
    .prepare(
      'SELECT v.make AS make, v.model AS model, COUNT(*) AS count ' + PUBLIC_CARS_FROM_SQL +
      " WHERE " + where + " AND v.model IS NOT NULL AND TRIM(v.model) != ''" +
      " AND (LOWER(v.model) LIKE ? ESCAPE '\\' OR LOWER(v.make || ' ' || v.model) LIKE ? ESCAPE '\\')" +
      ' GROUP BY v.make, v.model ORDER BY count DESC, make ASC, model ASC LIMIT 3'
    )
    .all(like, like);

  const cars = db
    .prepare(
      'SELECT v.id, v.year, v.make, v.model, v.trim, v.price, p.url AS primary_photo_url, COALESCE(v.trust_score, 0) AS trust_score, v.value_rating, v.value_pct, v.value_median, v.value_comparables,' +
      ' COALESCE(d.governorate, d.city) AS governorate ' + PUBLIC_CARS_FROM_SQL +
      ' LEFT JOIN vehicle_photos p ON p.vehicle_id = v.id AND p.is_primary = 1' +
      " WHERE " + where +
      " AND LOWER(v.year || ' ' || v.make || ' ' || v.model || ' ' || COALESCE(v.trim, '')) LIKE ? ESCAPE '\\'" +
      ' ORDER BY COALESCE(v.published_at, v.created_at) DESC LIMIT 3'
    )
    .all(like);

  // Cap the dropdown at 8 items: keep cars, then trim models, then makes.
  let overflow = makes.length + models.length + cars.length - 8;
  while (overflow > 0 && models.length > 1) { models.pop(); overflow--; }
  while (overflow > 0 && makes.length > 1) { makes.pop(); overflow--; }

  res.set('Cache-Control', 'no-store');
  return res.json({
    q: q,
    makes: makes.map(function (m) { return Object.assign({}, m, { logo_url: catalogMakeLogo(m.name) }); }),
    models: models,
    cars: cars
  });
});

app.get('/api/cars/count', function (req, res) {
  const total = countPublicCars(req.query);
  return res.json({ total: total });
});

app.get('/api/cars', function (req, res) {
  let limit = Number(req.query.limit);
  if (!limit || isNaN(limit) || limit < 1) limit = 24;
  if (limit > 60) limit = 60;

  let offset = Number(req.query.offset);
  if (isNaN(offset) || offset < 0) offset = 0;

  let sortKey = String(req.query.sort || 'newest').trim().toLowerCase();
  if (!PUBLIC_CARS_SORT[sortKey]) sortKey = 'newest';
  const orderBy = PUBLIC_CARS_SORT[sortKey];

  const filter = buildPublicCarsFilter(req.query);
  const total = countPublicCars(req.query);

  const listParams = filter.params.concat([limit, offset]);
  const listRows = db
    .prepare(
      `SELECT
        v.id, v.year, v.make, v.model, v.trim, v.mileage, v.price,
        v.body_type, v.transmission, v.fuel_type, v.car_condition, v.exterior_color,
        v.published_at,
        p.url AS primary_photo_url, COALESCE(v.trust_score, 0) AS trust_score, v.value_rating, v.value_pct, v.value_median, v.value_comparables,
        (SELECT COUNT(*) FROM vehicle_photos ph WHERE ph.vehicle_id = v.id) AS photo_count,
        (SELECT GROUP_CONCAT(url, char(31)) FROM (SELECT ph.url FROM vehicle_photos ph WHERE ph.vehicle_id = v.id ORDER BY ph.is_primary DESC, ph.display_order ASC, ph.id ASC LIMIT 5)) AS photo_urls,
        (SELECT COUNT(*) FROM vehicle_features vf WHERE vf.vehicle_id = v.id) AS feature_count,
        (SELECT GROUP_CONCAT(name, char(31)) FROM (SELECT f.name FROM vehicle_features vf JOIN features f ON f.id = vf.feature_id WHERE vf.vehicle_id = v.id ORDER BY${FEATURE_ORDER_SQL} LIMIT 3)) AS feature_preview,
        d.id AS dealer_id,
        d.business_name AS dealer_business_name,
        d.city AS dealer_city,
        d.state AS dealer_state,
        d.governorate AS dealer_governorate,
        d.phone AS dealer_phone, d.whatsapp AS dealer_whatsapp,
        d.logo_url AS dealer_logo_url
      ${PUBLIC_CARS_FROM_SQL}
      LEFT JOIN vehicle_photos p ON p.vehicle_id = v.id AND p.is_primary = 1
      WHERE ${filter.whereSql}
      ORDER BY ${orderBy}
      LIMIT ? OFFSET ?`
    )
    .all(...listParams);

  // Promoted listings that match the same filters are pinned above page 1 (max 2, tagged "Featured").
  let featured = [];
  if (offset === 0) {
    featured = db
      .prepare(
        `SELECT ${promoCardColumns()}
        ${PUBLIC_CARS_FROM_SQL}
        LEFT JOIN vehicle_photos p ON p.vehicle_id = v.id AND p.is_primary = 1
        WHERE ${filter.whereSql} AND ${PROMO_ACTIVE_SQL}
        ORDER BY v.promoted_at DESC, v.id DESC
        LIMIT 2`
      )
      .all(...filter.params)
      .map(mapPublicCarRow);
  }

  logSearchEvent(req, total);
  return res.json({ total: total, cars: listRows.map(mapPublicCarRow), featured: featured });
});

app.get('/api/vehicles', function (req, res) {
  const status = String(req.query.status || 'active').trim();
  if (status !== 'active') {
    return res.status(400).json({ error: 'Only status=active is supported' });
  }

  let limit = Number(req.query.limit);
  if (!limit || isNaN(limit) || limit < 1) limit = 6;
  if (limit > 60) limit = 60;

  const filter = buildPublicCarsFilter(req.query);
  const listParams = filter.params.concat([limit, 0]);
  const listRows = db
    .prepare(
      `SELECT
        v.id, v.year, v.make, v.model, v.trim, v.mileage, v.price,
        v.body_type, v.transmission, v.fuel_type, v.car_condition, v.exterior_color,
        v.published_at,
        p.url AS primary_photo_url, COALESCE(v.trust_score, 0) AS trust_score, v.value_rating, v.value_pct, v.value_median, v.value_comparables,
        d.id AS dealer_id,
        d.business_name AS dealer_business_name,
        d.city AS dealer_city,
        d.state AS dealer_state,
        d.governorate AS dealer_governorate,
        d.phone AS dealer_phone, d.whatsapp AS dealer_whatsapp,
        d.logo_url AS dealer_logo_url,
        (SELECT COUNT(*) FROM vehicle_photos ph WHERE ph.vehicle_id = v.id) AS photo_count
      ${PUBLIC_CARS_FROM_SQL}
      LEFT JOIN vehicle_photos p ON p.vehicle_id = v.id AND p.is_primary = 1
      WHERE ${filter.whereSql}
      ORDER BY ${PUBLIC_CARS_SORT.newest}
      LIMIT ? OFFSET ?`
    )
    .all(...listParams);

  return res.json({ vehicles: listRows.map(mapPublicCarRow) });
});

function mapPublicVehicleDetail(row, photoRows) {
  return {
    id: row.id,
    year: row.year,
    make: row.make,
    model: row.model,
    trim: row.trim,
    mileage: row.mileage,
    price: row.price,
    body_type: row.body_type,
    transmission: row.transmission,
    fuel_type: row.fuel_type,
    condition: row.car_condition === 'new' ? 'new' : 'used',
    exterior_color: row.exterior_color,
    interior_color: row.interior_color,
    drive_type: row.drive_type || null,
    engine: row.engine_spec || null,
    description: row.description,
    vin: row.vin,
    status: row.status,
    published_at: row.published_at,
    views: row.views != null ? row.views : 0,
    trust_score: row.trust_score != null ? Number(row.trust_score) : 0,
    trust_tier: trustTier(row.trust_score != null ? Number(row.trust_score) : 0),
    car_value: carValuePublic(row),
    photos: (photoRows || []).map(function (p) {
      return {
        id: p.id,
        url: p.url,
        is_primary: p.is_primary,
        display_order: p.display_order
      };
    }),
    dealer: {
      id: row.dealer_id,
      business_name: row.dealer_business_name,
      city: row.dealer_city,
      state: row.dealer_state,
      phone: row.dealer_phone,
      whatsapp: row.dealer_whatsapp || null,
      governorate: row.dealer_governorate || row.dealer_city || null,
      logo_url: row.dealer_logo_url || null,
      // Dealer Details card on the listing page: showroom address, website, and the saved map pin (Directions).
      address: row.dealer_address || null,
      website: row.dealer_website || null,
      lat: row.dealer_lat != null ? Number(row.dealer_lat) : null,
      lng: row.dealer_lng != null ? Number(row.dealer_lng) : null
    }
  };
}

// Public trust-score breakdown for a listing (factor verified / not, with check dates). No admin names or notes.
app.get('/api/cars/:id/trust', function (req, res) {
  const vehicleId = Number(req.params.id);
  if (!vehicleId || !Number.isInteger(vehicleId)) return res.status(404).json({ error: 'Listing not found' });
  const visibility = requestIsAdmin(req)
    ? ''
    : " AND d.status = 'approved' AND COALESCE(d.suspended, 0) = 0 AND v.status IN ('active', 'sold')";
  const row = db.prepare('SELECT v.id' + PUBLIC_CARS_FROM_SQL + ' WHERE v.id = ?' + visibility).get(vehicleId);
  if (!row) return res.status(404).json({ error: 'Listing not found' });
  res.set('Cache-Control', 'no-store');
  return res.json({ trust: getTrustRecord(vehicleId) });
});

// Public deal-rating explanation ("Priced 12% below the median of 6 similar cars").
app.get('/api/cars/:id/value', function (req, res) {
  const vehicleId = Number(req.params.id);
  if (!vehicleId || !Number.isInteger(vehicleId)) return res.status(404).json({ error: 'Listing not found' });
  const visibility = requestIsAdmin(req)
    ? ''
    : " AND d.status = 'approved' AND COALESCE(d.suspended, 0) = 0 AND v.status IN ('active', 'sold')";
  const row = db.prepare('SELECT v.*' + PUBLIC_CARS_FROM_SQL + ' WHERE v.id = ?' + visibility).get(vehicleId);
  if (!row) return res.status(404).json({ error: 'Listing not found' });
  const r = computeCarValue(row);
  const pub = carValueSettings.enabled && r.rating
    ? { rating: r.rating, label: CAR_VALUE_LABELS[r.rating], pct: r.pct, median: r.median, comparables: r.comparables }
    : null;
  res.set('Cache-Control', 'no-store');
  return res.json({
    value: pub,
    price: Number(row.price),
    explanation: carValueExplanation(row, r),
    method: {
      year_range: carValueSettings.year_range, mileage_pct: carValueSettings.mileage_pct,
      sold_months: carValueSettings.sold_months, min_comparables: carValueSettings.min_comparables,
      great_below_pct: carValueSettings.great_below_pct, good_below_pct: carValueSettings.good_below_pct, fair_band_pct: carValueSettings.fair_band_pct
    }
  });
});

// Home "Browse by Brand": makes with at least one active listing, most listings first, with the admin
// catalogue's short name and logo when it has them.
app.get('/api/cars/brands', function (req, res) {
  let limit = Number(req.query.limit);
  if (!limit || isNaN(limit) || limit < 1) limit = 12;
  if (limit > 50) limit = 50;
  const rows = db
    .prepare(
      `SELECT v.make AS name, COUNT(*) AS count
      ${PUBLIC_CARS_FROM_SQL}
      WHERE ${PUBLIC_CARS_BASE_WHERE} AND v.make IS NOT NULL AND TRIM(v.make) != ''
      GROUP BY v.make
      ORDER BY count DESC, v.make COLLATE NOCASE ASC
      LIMIT ?`
    )
    .all(limit);
  const makes = getPublicCatalog().makes || [];
  res.set('Cache-Control', 'no-store');
  return res.json({
    brands: rows.map(function (r) {
      const key = String(r.name).toLowerCase();
      const m = makes.find(function (x) { return String(x.name).toLowerCase() === key; });
      return { name: r.name, label: (m && m.short_name) || r.name, logo_url: (m && m.logo_url) || null, count: Number(r.count) || 0 };
    })
  });
});

// Home category tiles: active-listing counts for New / Used / Electric. A tile whose filter section is switched
// off in admin (Catalog → Filters) comes back null so the home page hides it.
app.get('/api/cars/categories', function (req, res) {
  const row = db
    .prepare(
      `SELECT
        SUM(CASE WHEN COALESCE(v.car_condition, 'used') = 'new' THEN 1 ELSE 0 END) AS new_count,
        SUM(CASE WHEN COALESCE(v.car_condition, 'used') = 'used' THEN 1 ELSE 0 END) AS used_count,
        SUM(CASE WHEN v.fuel_type = 'Electric' THEN 1 ELSE 0 END) AS electric_count
      ${PUBLIC_CARS_FROM_SQL}
      WHERE ${PUBLIC_CARS_BASE_WHERE}`
    )
    .get();
  const on = searchSettings.sections || {};
  res.set('Cache-Control', 'no-store');
  return res.json({
    new: on.condition === false ? null : Number(row.new_count) || 0,
    used: on.condition === false ? null : Number(row.used_count) || 0,
    electric: on.fuel_type === false ? null : Number(row.electric_count) || 0
  });
});

// Live promoted listings for the home page "Featured" section, most recently promoted first.
app.get('/api/cars/featured', function (req, res) {
  let limit = Number(req.query.limit);
  if (!limit || isNaN(limit) || limit < 1) limit = 6;
  if (limit > 12) limit = 12;
  const rows = db
    .prepare(
      `SELECT ${promoCardColumns()}
      ${PUBLIC_CARS_FROM_SQL}
      LEFT JOIN vehicle_photos p ON p.vehicle_id = v.id AND p.is_primary = 1
      WHERE ${PUBLIC_CARS_BASE_WHERE} AND ${PROMO_ACTIVE_SQL}
      ORDER BY v.promoted_at DESC, v.id DESC
      LIMIT ?`
    )
    .all(limit);
  res.set('Cache-Control', 'no-store');
  return res.json({ vehicles: rows.map(mapPublicCarRow) });
});

// Highest-scoring verified listings for the home page "Top Trust Scores" row (score 60+ only).
app.get('/api/cars/top-trust', function (req, res) {
  let limit = Number(req.query.limit);
  if (!limit || isNaN(limit) || limit < 1) limit = 10;
  if (limit > 24) limit = 24;
  const rows = db
    .prepare(
      `SELECT
        v.id, v.year, v.make, v.model, v.trim, v.mileage, v.price,
        v.body_type, v.transmission, v.fuel_type, v.car_condition, v.exterior_color,
        v.published_at,
        p.url AS primary_photo_url, COALESCE(v.trust_score, 0) AS trust_score, v.value_rating, v.value_pct, v.value_median, v.value_comparables,
        (SELECT COUNT(*) FROM vehicle_photos ph WHERE ph.vehicle_id = v.id) AS photo_count,
        d.id AS dealer_id,
        d.business_name AS dealer_business_name,
        d.city AS dealer_city,
        d.state AS dealer_state,
        d.governorate AS dealer_governorate,
        d.phone AS dealer_phone, d.whatsapp AS dealer_whatsapp,
        d.logo_url AS dealer_logo_url
      ${PUBLIC_CARS_FROM_SQL}
      LEFT JOIN vehicle_photos p ON p.vehicle_id = v.id AND p.is_primary = 1
      WHERE ${PUBLIC_CARS_BASE_WHERE} AND COALESCE(v.trust_score, 0) >= 60
      ORDER BY v.trust_score DESC, COALESCE(v.published_at, v.created_at) DESC, v.id DESC
      LIMIT ?`
    )
    .all(limit);
  res.set('Cache-Control', 'no-store');
  return res.json({ vehicles: rows.map(mapPublicCarRow) });
});

// Similar cars for the detail page: same make OR same body type, price within ±30%, active only,
// excluding the car itself. Same-make matches come first, then the closest prices. Max 6.
// Works for sold listings too (the sold banner links down to this section).
app.get('/api/cars/:id/similar', function (req, res) {
  const vehicleId = Number(req.params.id);
  if (!vehicleId || !Number.isInteger(vehicleId)) return res.status(404).json({ error: 'Listing not found' });
  const visibility = requestIsAdmin(req)
    ? ''
    : " AND d.status = 'approved' AND COALESCE(d.suspended, 0) = 0 AND v.status IN ('active', 'sold')";
  const base = db.prepare('SELECT v.id, v.make, v.body_type, v.price' + PUBLIC_CARS_FROM_SQL + ' WHERE v.id = ?' + visibility).get(vehicleId);
  if (!base) return res.status(404).json({ error: 'Listing not found' });
  const price = Number(base.price) || 0;
  const make = String(base.make || '').trim();
  const body = String(base.body_type || '').trim();
  if (!price || (!make && !body)) return res.json({ vehicles: [] });
  const conds = [];
  const params = [vehicleId];
  if (make) { conds.push('LOWER(TRIM(v.make)) = LOWER(?)'); params.push(make); }
  if (body) { conds.push('LOWER(TRIM(v.body_type)) = LOWER(?)'); params.push(body); }
  params.push(Math.floor(price * 0.7), Math.ceil(price * 1.3));
  // ORDER BY: same make first (when the base has one), then closest price.
  const orderSql = (make ? 'CASE WHEN LOWER(TRIM(v.make)) = LOWER(?) THEN 0 ELSE 1 END, ' : '') + 'ABS(v.price - ?) ASC, v.id DESC';
  if (make) params.push(make);
  params.push(Math.round(price));
  const rows = db
    .prepare(
      `SELECT
        v.id, v.year, v.make, v.model, v.trim, v.mileage, v.price,
        v.body_type, v.transmission, v.fuel_type, v.car_condition, v.exterior_color,
        v.published_at,
        p.url AS primary_photo_url, COALESCE(v.trust_score, 0) AS trust_score, v.value_rating, v.value_pct, v.value_median, v.value_comparables,
        d.id AS dealer_id,
        d.business_name AS dealer_business_name,
        d.city AS dealer_city,
        d.state AS dealer_state,
        d.governorate AS dealer_governorate,
        d.phone AS dealer_phone, d.whatsapp AS dealer_whatsapp,
        d.logo_url AS dealer_logo_url
      ${PUBLIC_CARS_FROM_SQL}
      LEFT JOIN vehicle_photos p ON p.vehicle_id = v.id AND p.is_primary = 1
      WHERE ${PUBLIC_CARS_BASE_WHERE} AND v.id != ? AND (${conds.join(' OR ')}) AND v.price BETWEEN ? AND ?
      ORDER BY ${orderSql}
      LIMIT 6`
    )
    .all(...params);
  res.set('Cache-Control', 'no-store');
  return res.json({ vehicles: rows.map(mapPublicCarRow) });
});

app.get('/api/cars/:id', function (req, res) {
  const vehicleId = Number(req.params.id);
  if (!vehicleId || !Number.isInteger(vehicleId)) {
    return res.status(404).json({ error: 'Listing not found' });
  }

  // Admins may preview any listing (paused, draft, archived, suspended dealer) from the admin panel.
  const visibility = requestIsAdmin(req)
    ? ''
    : " AND d.status = 'approved' AND COALESCE(d.suspended, 0) = 0 AND v.status IN ('active', 'sold')";
  const row = db
    .prepare(
      `SELECT
        v.id, v.year, v.make, v.model, v.trim, v.mileage, v.price,
        v.body_type, v.transmission, v.fuel_type, v.car_condition, v.exterior_color, v.interior_color,
        v.drive_type, v.engine_spec,
        v.description, v.vin, v.status, v.published_at, COALESCE(v.views, 0) AS views,
        COALESCE(v.trust_score, 0) AS trust_score,
        v.value_rating, v.value_pct, v.value_median, v.value_comparables,
        COALESCE(v.admin_paused, 0) AS admin_paused, v.admin_pause_reason,
        d.id AS dealer_id, d.business_name AS dealer_business_name,
        d.city AS dealer_city, d.state AS dealer_state, d.phone AS dealer_phone,
        d.whatsapp AS dealer_whatsapp, d.governorate AS dealer_governorate, d.logo_url AS dealer_logo_url,
        d.address AS dealer_address, d.website AS dealer_website, d.lat AS dealer_lat, d.lng AS dealer_lng
      ${PUBLIC_CARS_FROM_SQL}
      WHERE v.id = ?` + visibility
    )
    .get(vehicleId);

  if (!row) {
    return res.status(404).json({ error: 'Listing not found' });
  }

  const photos = db
    .prepare(
      `SELECT id, url, is_primary, display_order
       FROM vehicle_photos
       WHERE vehicle_id = ?
       ORDER BY is_primary DESC, display_order ASC, id ASC`
    )
    .all(vehicleId);

  const vehicle = mapPublicVehicleDetail(row, photos);
  vehicle.features = getVehicleFeatures(vehicleId);
  return res.json({ vehicle: vehicle });
});

app.post('/api/cars/:id/view', function (req, res) {
  const vehicleId = Number(req.params.id);
  if (!vehicleId || !Number.isInteger(vehicleId)) {
    return res.status(404).json({ error: 'Listing not found' });
  }

  const info = db
    .prepare(
      `UPDATE vehicles SET views = COALESCE(views, 0) + 1
       WHERE id = ? AND status = 'active'
       AND dealership_id IN (
         SELECT id FROM dealerships WHERE status = 'approved' AND COALESCE(suspended, 0) = 0
       )`
    )
    .run(vehicleId);

  if (!info.changes) {
    return res.status(404).json({ error: 'Listing not found' });
  }

  const viewed = db.prepare('SELECT COALESCE(v.views, 0) AS views, v.dealership_id, ' + PROMO_ACTIVE_SQL + ' AS promo_live FROM vehicles v WHERE v.id = ?').get(vehicleId);
  const views = viewed.views;
  if (viewLogAllowed(req.ip || 'unknown')) {
    try {
      const promoted = req.body && req.body.promoted === true && Number(viewed.promo_live) ? 1 : 0;
      db.prepare('INSERT INTO view_events (vehicle_id, dealership_id, promoted, created_at) VALUES (?, ?, ?, ?)')
        .run(vehicleId, viewed.dealership_id, promoted, new Date().toISOString());
    } catch (err) {
      console.error('view event log failed:', err && err.message);
    }
  }
  return res.json({ views: views });
});

app.post('/api/inquiries', requireBuyer, buyerSuspendedGuard, function (req, res) {
  const body = req.body || {};
  const vehicleId = Number(body.vehicle_id);
  const message = String(body.message || '').trim();

  if (!vehicleId || !Number.isInteger(vehicleId)) {
    return res.status(400).json({ error: 'vehicle_id is required' });
  }
  if (message.length < 10) {
    return res.status(400).json({ error: 'Message must be at least 10 characters' });
  }
  if (message.length > 1000) {
    return res.status(400).json({ error: 'Message must be 1000 characters or less' });
  }

  const vehicle = db
    .prepare(
      `SELECT v.id, v.dealership_id, v.status, d.status AS dealer_status
       FROM vehicles v
       INNER JOIN dealerships d ON d.id = v.dealership_id
       WHERE v.id = ?`
    )
    .get(vehicleId);

  if (!vehicle || vehicle.status !== 'active' || vehicle.dealer_status !== 'approved') {
    return res.status(404).json({ error: 'Listing not found' });
  }

  const buyerPhone =
    req.user.phone != null && String(req.user.phone).trim()
      ? String(req.user.phone).trim()
      : '';

  const createdAt = new Date().toISOString();
  const info = db
    .prepare(
      `INSERT INTO inquiries (
        vehicle_id, dealership_id, buyer_name, buyer_email, buyer_phone, message, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'new', ?)`
    )
    .run(
      vehicleId,
      vehicle.dealership_id,
      req.user.full_name,
      req.user.email,
      buyerPhone,
      message,
      createdAt
    );

  notifyDealerOfInquiry(vehicle.dealership_id, vehicleId, req.user, message, buyerPhone, createdAt);
  return res.status(201).json({ id: info.lastInsertRowid });
});

const MESSAGING_ATTACHMENT_TYPES = { image: true, video: true, file: true };

function messagingViewerContext(req) {
  if (req.messagingRole === 'buyer') {
    return { role: 'buyer', userId: req.user.id, dealershipId: null };
  }
  if (req.messagingRole === 'dealer') {
    return { role: 'dealer', userId: req.user.id, dealershipId: req.dealership.id };
  }
  return null;
}

// WS client registry: conversationId -> Set of {ws, userId, role, dealershipId}
const wsClients = new Map();

function wsRegister(conversationId, client) {
  if (!wsClients.has(conversationId)) wsClients.set(conversationId, new Set());
  wsClients.get(conversationId).add(client);
}

function wsUnregister(conversationId, client) {
  const set = wsClients.get(conversationId);
  if (set) { set.delete(client); if (!set.size) wsClients.delete(conversationId); }
}

function wsBroadcastMessage(conversationId, message, senderUserId) {
  const set = wsClients.get(conversationId);
  if (!set) return;
  const payload = JSON.stringify({ type: 'message', message: message });
  set.forEach(function (client) {
    if (client.ws.readyState === 1 && client.userId !== senderUserId) { // OPEN, skip sender
      try { client.ws.send(payload); } catch (e) {}
    }
  });
}

app.post(
  '/api/conversations/:id/attachments/upload',
  requireMessagingAuth,
  messagingSuspendedGuard,
  function (req, res, next) {
    const messagingUpload = multer({
      storage: multer.memoryStorage(),
      limits: { fileSize: 50 * 1024 * 1024 },
      fileFilter: function (req, file, cb) {
        const allowed = [
          'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/heic', 'image/heif',
          'video/mp4', 'video/quicktime', 'video/webm', 'video/x-msvideo',
          'application/pdf', 'application/msword',
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          'application/vnd.ms-excel',
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'text/plain'
        ];
        if (allowed.includes(file.mimetype)) return cb(null, true);
        return cb(new Error('File type not allowed'));
      }
    });
    messagingUpload.single('photo')(req, res, function (err) {
      if (err) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(400).json({ error: 'File must be 50 MB or smaller' });
        }
        return res.status(400).json({ error: err.message || 'Invalid file' });
      }
      return next();
    });
  },
  async function (req, res) {
    if (!r2Configured()) {
      return res.status(503).json({ error: 'File storage is not configured' });
    }
    const conversationId = Number(req.params.id);
    if (!conversationId) {
      return res.status(400).json({ error: 'Invalid conversation id' });
    }

    const conversation = conversationsLib.getConversationById(conversationId);
    if (!conversation) {
      return res.status(404).json({ error: 'Conversation not found' });
    }

    const viewer = messagingViewerContext(req);
    if (!viewer || !conversationsLib.isParticipant(conversation, viewer)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    if (!req.file || !req.file.buffer) {
      return res.status(400).json({ error: 'File is required' });
    }

    const mime = req.file.mimetype;
    const fileType = mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : 'file';
    const originalName = req.file.originalname || 'file';
    let ext = originalName.includes('.') ? originalName.split('.').pop().toLowerCase() : 'bin';
    let fileBuffer = req.file.buffer;
    let contentType = mime;
    let sizeBytes = req.file.size;

    if (fileType === 'image') {
      try {
        fileBuffer = await sharp(req.file.buffer)
          .rotate()
          .resize({ width: 1600, withoutEnlargement: true })
          .jpeg({ quality: 82 })
          .toBuffer();
        contentType = 'image/jpeg';
        ext = 'jpg';
        sizeBytes = fileBuffer.length;
      } catch (e) {
        console.error(e);
        return res.status(400).json({ error: 'Could not process image' });
      }
    }

    const randomStr = Math.random().toString(36).slice(2, 10);
    const key = 'messages/' + conversationId + '/' + Date.now() + '-' + randomStr + '.' + ext;
    const publicBase = String(r2PublicUrl).replace(/\/$/, '');

    try {
      await r2.send(
        new PutObjectCommand({
          Bucket: r2Bucket,
          Key: key,
          Body: fileBuffer,
          ContentType: contentType,
        })
      );
    } catch (e) {
      console.error('R2 PutObject failed (messaging):', e && e.message);
      return res.status(502).json({ error: 'Could not upload file to storage' });
    }

    return res.json({
      url: publicBase + '/' + key,
      file_type: fileType,
      mime_type: mime,
      filename: originalName,
      size_bytes: sizeBytes
    });
  }
);

app.get('/api/conversations/unread-count', requireMessagingAuth, function (req, res) {
  if (req.messagingRole === 'admin') {
    return res.status(403).json({ error: 'Forbidden' });
  }
  if (req.messagingRole === 'buyer') {
    return res.json(conversationsLib.unreadSummaryForBuyer(req.user.id));
  }
  if (req.messagingRole === 'dealer') {
    return res.json(conversationsLib.unreadSummaryForDealer(req.dealership.id));
  }
  return res.status(401).json({ error: 'Unauthorized' });
});

app.post('/api/conversations', requireMessagingAuth, messagingSuspendedGuard, function (req, res) {
  if (req.messagingRole === 'dealer') {
    return res.status(400).json({ error: 'Dealers cannot start conversations in v1.' });
  }
  if (req.messagingRole !== 'buyer') {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const body = req.body || {};
  const dealershipId = Number(body.dealership_id);
  if (!dealershipId || !Number.isInteger(dealershipId)) {
    return res.status(400).json({ error: 'dealership_id is required' });
  }

  const dealership = conversationsLib.getApprovedDealership(dealershipId);
  if (!dealership) {
    return res.status(400).json({ error: 'Dealership not found or not approved' });
  }

  let vehicleId = null;
  if (body.vehicle_id != null && body.vehicle_id !== '') {
    vehicleId = Number(body.vehicle_id);
    if (!vehicleId || !Number.isInteger(vehicleId)) {
      return res.status(400).json({ error: 'Invalid vehicle_id' });
    }
    const vCheck = conversationsLib.validateVehicleForDealership(vehicleId, dealershipId);
    if (!vCheck.ok) {
      return res.status(400).json({ error: vCheck.error });
    }
  }

  const conversation = conversationsLib.findOrCreateConversation({
    buyerId: req.user.id,
    dealershipId: dealershipId,
    vehicleId: vehicleId
  });

  return res.status(200).json(conversation);
});

app.get('/api/conversations', requireMessagingAuth, function (req, res) {
  if (req.messagingRole === 'admin') {
    return res.status(403).json({ error: 'Forbidden' });
  }

  let limit = Number(req.query.limit);
  if (!limit || isNaN(limit) || limit < 1) limit = 20;
  if (limit > 100) limit = 100;
  let offset = Number(req.query.offset);
  if (isNaN(offset) || offset < 0) offset = 0;

  let result;
  if (req.messagingRole === 'buyer') {
    result = conversationsLib.listConversationsForBuyer(req.user.id, limit, offset);
  } else if (req.messagingRole === 'dealer') {
    result = conversationsLib.listConversationsForDealer(req.dealership.id, limit, offset);
  } else {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  return res.json({
    total: result.total,
    conversations: result.conversations
  });
});

app.get('/api/conversations/:id/messages', requireMessagingAuth, function (req, res) {
  const conversationId = Number(req.params.id);
  if (!conversationId) {
    return res.status(400).json({ error: 'Invalid conversation id' });
  }

  const conversation = conversationsLib.getConversationById(conversationId);
  if (!conversation) {
    return res.status(404).json({ error: 'Conversation not found' });
  }

  const viewer = messagingViewerContext(req);
  if (!viewer || !conversationsLib.isParticipant(conversation, viewer)) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  let limit = Number(req.query.limit);
  if (!limit || isNaN(limit) || limit < 1) limit = 50;
  if (limit > 100) limit = 100;

  const beforeId = req.query.before_id ? Number(req.query.before_id) : null;
  if (req.query.before_id != null && (!beforeId || !Number.isInteger(beforeId))) {
    return res.status(400).json({ error: 'Invalid before_id' });
  }

  conversationsLib.markConversationRead(conversationId, req.messagingRole);

  const loaded = conversationsLib.loadMessages(conversationId, limit, beforeId);
  const messages = loaded.messages.map(conversationsLib.enrichMessage);

  return res.json({ messages: messages, has_more: loaded.has_more });
});

app.post('/api/conversations/:id/messages', requireMessagingAuth, messagingSuspendedGuard, function (req, res) {
  const conversationId = Number(req.params.id);
  if (!conversationId) {
    return res.status(400).json({ error: 'Invalid conversation id' });
  }

  const conversation = conversationsLib.getConversationById(conversationId);
  if (!conversation) {
    return res.status(404).json({ error: 'Conversation not found' });
  }

  const viewer = messagingViewerContext(req);
  if (!viewer || !conversationsLib.isParticipant(conversation, viewer)) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  if (req.messagingRole === 'buyer') {
    const dealerRow = db.prepare('SELECT suspended FROM dealerships WHERE id = ?').get(conversation.dealership_id);
    if (dealerRow && dealerRow.suspended) {
      return res.status(403).json({ error: 'This dealer is currently unavailable. Messages cannot be sent right now.', code: 'DEALER_SUSPENDED' });
    }
  }

  const body = req.body || {};
  const textBody = body.body != null ? String(body.body).trim() : '';
  const attachments = Array.isArray(body.attachments) ? body.attachments : [];

  if (!textBody && attachments.length === 0) {
    return res.status(400).json({ error: 'Message must include text or attachments' });
  }
  if (textBody.length > 5000) {
    return res.status(400).json({ error: 'Message body must be 5000 characters or less' });
  }

  const normalizedAttachments = [];
  for (let i = 0; i < attachments.length; i++) {
    const a = attachments[i] || {};
    const url = String(a.url || '').trim();
    const fileType = String(a.file_type || '').trim();
    if (!url || !fileType) {
      return res.status(400).json({ error: 'Each attachment requires url and file_type' });
    }
    if (!MESSAGING_ATTACHMENT_TYPES[fileType]) {
      return res.status(400).json({ error: 'Invalid file_type on attachment' });
    }
    normalizedAttachments.push({
      url: url,
      file_type: fileType,
      mime_type: a.mime_type != null ? String(a.mime_type) : null,
      filename: a.filename != null ? String(a.filename) : null,
      size_bytes: a.size_bytes != null ? Number(a.size_bytes) : null,
      thumbnail_url: a.thumbnail_url != null ? String(a.thumbnail_url) : null,
      width: a.width != null ? Number(a.width) : null,
      height: a.height != null ? Number(a.height) : null,
      duration_seconds: a.duration_seconds != null ? Number(a.duration_seconds) : null
    });
  }

  try {
    const message = conversationsLib.insertMessage({
      conversationId: conversationId,
      senderId: req.user.id,
      body: textBody || null,
      attachments: normalizedAttachments
    });
    wsBroadcastMessage(conversationId, message, req.user.id);
    if (req.messagingRole === 'buyer') notifyDealerOfNewMessage(conversation, message, req.user);
    else if (req.messagingRole === 'dealer') notifyBuyerOfDealerReply(conversation, message);
    return res.status(201).json(message);
  } catch (err) {
    console.error(err);
    if (err && String(err.message).indexOf('CHECK') !== -1) {
      return res.status(400).json({ error: 'Invalid message content' });
    }
    return res.status(500).json({ error: 'Could not send message' });
  }
});

app.get('/api/dealer/stats', requireDealer, function (req, res) {
  const dealershipId = req.dealership.id;
  const activeListings = db
    .prepare("SELECT COUNT(*) AS c FROM vehicles WHERE dealership_id = ? AND status = 'active'")
    .get(dealershipId).c;
  const draftListings = db
    .prepare("SELECT COUNT(*) AS c FROM vehicles WHERE dealership_id = ? AND status = 'draft'")
    .get(dealershipId).c;
  const totalListings = db
    .prepare("SELECT COUNT(*) AS c FROM vehicles WHERE dealership_id = ? AND status != 'archived'")
    .get(dealershipId).c;
  const totalViews30d = db
    .prepare("SELECT COALESCE(SUM(views), 0) AS s FROM vehicles WHERE dealership_id = ? AND status != 'archived'")
    .get(dealershipId).s;
  const newInquiries = db
    .prepare("SELECT COUNT(*) AS c FROM inquiries WHERE dealership_id = ? AND status = 'new'")
    .get(dealershipId).c;
  const soldThisMonth = db
    .prepare(
      `SELECT COUNT(*) AS c FROM vehicles
       WHERE dealership_id = ? AND status = 'sold'
       AND strftime('%Y-%m', COALESCE(updated_at, created_at)) = strftime('%Y-%m', 'now')`
    )
    .get(dealershipId).c;

  const plan = getDealerPlan(dealershipId);
  const engagement = engagementSummary(dealershipId);
  return res.json({
    active_listings: activeListings,
    draft_listings: draftListings,
    total_listings: totalListings,
    total_views_30d: totalViews30d,
    new_inquiries: newInquiries,
    sold_this_month: soldThisMonth,
    plan: plan.plan,
    listing_limit: plan.listing_limit,
    listings_used: countPlanListings(dealershipId, 0),
    engagements_30d: engagement.total,
    engagement_breakdown: engagement.breakdown
  });
});

app.get('/api/dealer/vehicles', requireDealer, function (req, res) {
  const statusParam = req.query.status;
  let statusFilter = 'default';
  if (statusParam != null && String(statusParam).trim() !== '') {
    statusFilter = String(statusParam).trim().toLowerCase();
  }
  const allowed = { active: true, draft: true, sold: true, paused: true, archived: true, all: true };
  if (!allowed[statusFilter]) statusFilter = 'default';

  let limit = Number(req.query.limit);
  if (!limit || isNaN(limit) || limit < 1) limit = 20;
  if (limit > 100) limit = 100;

  let sql = `
    SELECT
      v.id, v.year, v.make, v.model, v.trim, v.mileage, v.price, v.status,
      COALESCE(v.views, 0) AS views,
      v.published_at,
      COALESCE(v.admin_paused, 0) AS admin_paused, v.admin_pause_reason,
      p.url AS primary_photo_url, COALESCE(v.trust_score, 0) AS trust_score, v.value_rating, v.value_pct, v.value_median, v.value_comparables,
      v.promoted_from, v.promoted_until, ${PROMO_ACTIVE_SQL} AS promo_live, ${PROMO_CURRENT_SQL} AS promo_current
    FROM vehicles v
    LEFT JOIN vehicle_photos p ON p.vehicle_id = v.id AND p.is_primary = 1
    WHERE v.dealership_id = ?
  `;
  const params = [req.dealership.id];
  if (statusFilter === 'all') {
    // include archived
  } else if (statusFilter === 'archived') {
    sql += " AND v.status = 'archived'";
  } else if (statusFilter === 'default') {
    sql += " AND v.status != 'archived'";
  } else {
    sql += ' AND v.status = ?';
    params.push(statusFilter);
  }
  sql += ' ORDER BY COALESCE(v.updated_at, v.created_at) DESC LIMIT ?';
  params.push(limit);

  const vehicles = db.prepare(sql).all(...params);
  const notices = trustNoticesForDealership(req.dealership.id);
  vehicles.forEach(function (v) { v.trust_notices = notices[v.id] || []; });
  return res.json({ vehicles: vehicles });
});

// Dealer: silent draft on add-vehicle page load
app.post('/api/vehicles/draft', requireDealer, dealerSuspendedGuard, function (req, res) {
  const createdAt = new Date().toISOString();
  const year = currentYear();
  try {
    const info = db
      .prepare(
        `INSERT INTO vehicles (
          dealership_id, vin, year, make, model, trim, mileage, price,
          body_type, transmission, fuel_type, exterior_color, interior_color, description,
          status, created_at, updated_at
        ) VALUES (?, '', ?, '', '', NULL, 0, 0, NULL, NULL, NULL, NULL, NULL, NULL, 'draft', ?, ?)`
      )
      .run(req.dealership.id, year, createdAt, createdAt);
    const row = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(info.lastInsertRowid);
    return res.status(201).json({ vehicle: row });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: 'Could not create draft' });
  }
});

app.get('/api/vehicles/:id', requireDealer, function (req, res) {
  const vehicleId = Number(req.params.id);
  if (!vehicleId) return res.status(400).json({ error: 'Invalid vehicle id' });
  const vehicle = db
    .prepare('SELECT * FROM vehicles WHERE id = ? AND dealership_id = ?')
    .get(vehicleId, req.dealership.id);
  if (!vehicle) return res.status(403).json({ error: 'Forbidden' });
  const photos = db
    .prepare(
      'SELECT id, vehicle_id, url, display_order, is_primary FROM vehicle_photos WHERE vehicle_id = ? ORDER BY display_order ASC, id ASC'
    )
    .all(vehicleId);
  const dealership = db
    .prepare('SELECT business_name, city, state FROM dealerships WHERE id = ?')
    .get(vehicle.dealership_id);
  return res.json({
    vehicle: vehicle,
    photos: photos,
    feature_ids: getVehicleFeatureIds(vehicleId),
    features: getVehicleFeatures(vehicleId),
    dealership: dealership
      ? {
          business_name: dealership.business_name,
          city: dealership.city,
          state: dealership.state
        }
      : null
  });
});

app.patch('/api/vehicles/:id', requireDealer, dealerSuspendedGuard, function (req, res) {
  const vehicleId = Number(req.params.id);
  if (!vehicleId) return res.status(400).json({ error: 'Invalid vehicle id' });
  const existing = db
    .prepare('SELECT * FROM vehicles WHERE id = ? AND dealership_id = ?')
    .get(vehicleId, req.dealership.id);
  if (!existing) return res.status(403).json({ error: 'Forbidden' });

  const { updates, errors } = applyDraftPatchFromBody(req.body || {});
  if (errors.length) return res.status(400).json({ error: errors[0] });
  if (Object.keys(updates).length === 0) {
    return res.json({ vehicle: existing });
  }

  const cols = Object.keys(updates);
  const sets = cols.map(function (c) {
    return c + ' = ?';
  });
  const values = cols.map(function (c) {
    return updates[c];
  });
  values.push(vehicleId, req.dealership.id);
  db.prepare(
    'UPDATE vehicles SET ' + sets.join(', ') + ' WHERE id = ? AND dealership_id = ?'
  ).run(...values);
  touchVehicleUpdatedAt(vehicleId);

  // Integrity: editing a verified field removes that factor's verification.
  const changedFields = cols.filter(function (c) { return trustValuesDiffer(existing[c], updates[c]); });
  const trustCleared = clearTrustFactorsForFields(vehicleId, changedFields);
  recomputeTrustScore(vehicleId);
  if (changedFields.some(function (c) { return ['price', 'mileage', 'year', 'make', 'model'].indexOf(c) !== -1; })) {
    const after = db.prepare('SELECT make, model FROM vehicles WHERE id = ?').get(vehicleId);
    recomputeCarValuesForModel(after.make, after.model);
    if (existing.make !== after.make || existing.model !== after.model) recomputeCarValuesForModel(existing.make, existing.model);
  }

  const row = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(vehicleId);
  return res.json({ vehicle: row, trust_cleared: trustCleared });
});

app.post('/api/vehicles/:id/publish', requireDealer, dealerSuspendedGuard, function (req, res) {
  const vehicleId = Number(req.params.id);
  if (!vehicleId) return res.status(400).json({ error: 'Invalid vehicle id' });
  const vehicle = db
    .prepare('SELECT * FROM vehicles WHERE id = ? AND dealership_id = ?')
    .get(vehicleId, req.dealership.id);
  if (!vehicle) return res.status(403).json({ error: 'Forbidden' });
  if (vehicle.status === 'archived') {
    return res.status(400).json({
      error: 'Cannot publish an archived listing. Restore it first.'
    });
  }
  const pausedErr = adminPausedError(vehicle);
  if (pausedErr) return res.status(403).json(pausedErr);

  const photoCount = db
    .prepare('SELECT COUNT(*) AS c FROM vehicle_photos WHERE vehicle_id = ?')
    .get(vehicleId).c;
  const publishErr = validateForPublish(vehicle, photoCount);
  if (publishErr) return res.status(400).json(publishErr);

  // Plan limit: only vehicles that are not already counted (drafts) can push the dealer over.
  if (vehicle.status === 'draft') {
    const limitErr = listingLimitError(req.dealership.id, vehicleId);
    if (limitErr) return res.status(403).json(limitErr);
  }

  const publishedAt = new Date().toISOString();
  db.prepare("UPDATE vehicles SET status = 'active', published_at = ?, updated_at = ? WHERE id = ?").run(
    publishedAt,
    publishedAt,
    vehicleId
  );
  recomputeTrustScore(vehicleId);
  recomputeCarValuesForModel(vehicle.make, vehicle.model);
  const row = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(vehicleId);
  return res.json({ vehicle: row });
});

app.delete('/api/vehicles/:id', requireDealer, dealerSuspendedGuard, function (req, res) {
  const vehicleId = Number(req.params.id);
  if (!vehicleId) return res.status(400).json({ error: 'Invalid vehicle id' });
  const vehicle = db
    .prepare('SELECT * FROM vehicles WHERE id = ? AND dealership_id = ?')
    .get(vehicleId, req.dealership.id);
  if (!vehicle) return res.status(403).json({ error: 'Forbidden' });

  const now = new Date().toISOString();
  db.prepare("UPDATE vehicles SET status = 'archived', updated_at = ? WHERE id = ? AND dealership_id = ?").run(
    now,
    vehicleId,
    req.dealership.id
  );
  return res.status(200).json({ message: 'Listing archived' });
});

app.post('/api/vehicles/:id/pause', requireDealer, dealerSuspendedGuard, function (req, res) {
  const vehicleId = Number(req.params.id);
  if (!vehicleId) return res.status(400).json({ error: 'Invalid vehicle id' });
  const vehicle = db
    .prepare('SELECT * FROM vehicles WHERE id = ? AND dealership_id = ?')
    .get(vehicleId, req.dealership.id);
  if (!vehicle) return res.status(403).json({ error: 'Forbidden' });
  if (vehicle.status !== 'active') {
    return res.status(400).json({ error: 'Only active listings can be paused' });
  }
  const now = new Date().toISOString();
  db.prepare("UPDATE vehicles SET status = 'paused', updated_at = ? WHERE id = ?").run(now, vehicleId);
  recomputeCarValuesForModel(vehicle.make, vehicle.model);
  const row = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(vehicleId);
  return res.json({ vehicle: row });
});

app.post('/api/vehicles/:id/resume', requireDealer, dealerSuspendedGuard, function (req, res) {
  const vehicleId = Number(req.params.id);
  if (!vehicleId) return res.status(400).json({ error: 'Invalid vehicle id' });
  const vehicle = db
    .prepare('SELECT * FROM vehicles WHERE id = ? AND dealership_id = ?')
    .get(vehicleId, req.dealership.id);
  if (!vehicle) return res.status(403).json({ error: 'Forbidden' });
  if (vehicle.status !== 'paused') {
    return res.status(400).json({ error: 'Only paused listings can be resumed' });
  }
  const pausedErr = adminPausedError(vehicle);
  if (pausedErr) return res.status(403).json(pausedErr);
  const now = new Date().toISOString();
  db.prepare("UPDATE vehicles SET status = 'active', updated_at = ? WHERE id = ?").run(now, vehicleId);
  recomputeCarValuesForModel(vehicle.make, vehicle.model);
  const row = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(vehicleId);
  return res.json({ vehicle: row });
});

app.post('/api/vehicles/:id/mark-sold', requireDealer, dealerSuspendedGuard, function (req, res) {
  const vehicleId = Number(req.params.id);
  if (!vehicleId) return res.status(400).json({ error: 'Invalid vehicle id' });
  const vehicle = db
    .prepare('SELECT * FROM vehicles WHERE id = ? AND dealership_id = ?')
    .get(vehicleId, req.dealership.id);
  if (!vehicle) return res.status(403).json({ error: 'Forbidden' });
  if (vehicle.status === 'draft' || vehicle.status === 'archived') {
    return res.status(400).json({ error: 'Cannot mark this listing as sold' });
  }
  if (vehicle.status !== 'active' && vehicle.status !== 'paused') {
    return res.status(400).json({ error: 'Only active or paused listings can be marked as sold' });
  }
  const pausedErr = adminPausedError(vehicle);
  if (pausedErr) return res.status(403).json(pausedErr);
  const now = new Date().toISOString();
  db.prepare("UPDATE vehicles SET status = 'sold', updated_at = ?, sold_at = ? WHERE id = ?").run(now, now, vehicleId);
  recomputeCarValuesForModel(vehicle.make, vehicle.model);
  const row = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(vehicleId);
  return res.json({ vehicle: row });
});

// ---- Period reports: calendar days in Egypt time (Africa/Cairo, DST-aware) ----
// Rows are stored in UTC (ISO, or SQLite 'YYYY-MM-DD HH:MM:SS' for conversations). A range is inclusive Cairo
// dates from..to; rows are fetched from a UTC window one day wider on each side, then filtered by their Cairo
// date in JS, so DST and the UTC offset never shift a row into the wrong day.
const REPORT_TZ = 'Africa/Cairo';
const REPORT_MAX_DAYS = 731;
const reportDayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: REPORT_TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
const reportHourFmt = new Intl.DateTimeFormat('en-GB', { timeZone: REPORT_TZ, hour: '2-digit', hourCycle: 'h23' });
function reportMs(ts) {
  if (!ts) return NaN;
  let str = String(ts);
  if (str.indexOf('T') === -1) str = str.replace(' ', 'T') + 'Z';
  return Date.parse(str);
}
function reportDay(ms) { return reportDayFmt.format(new Date(ms)); }
function reportAddDays(ymd, n) { const d = new Date(ymd + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function reportSpanDays(from, to) { return Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86400000) + 1; }
// ?from=YYYY-MM-DD&to=YYYY-MM-DD (Cairo dates). Defaults to the last 30 days; 'to' is clamped to today.
function parseReportRange(query) {
  const today = reportDay(Date.now());
  const ok = function (v) {
    const str = String(v || '');
    return /^\d{4}-\d{2}-\d{2}$/.test(str) && !isNaN(Date.parse(str + 'T00:00:00Z')) && new Date(str + 'T00:00:00Z').toISOString().slice(0, 10) === str;
  };
  let to = ok(query.to) ? String(query.to) : today;
  if (to > today) to = today;
  let from = ok(query.from) ? String(query.from) : reportAddDays(to, -29);
  if (from > to) return { error: 'The start date must be on or before the end date.' };
  if (reportSpanDays(from, to) > REPORT_MAX_DAYS) return { error: 'Choose a period of at most two years.' };
  return { from: from, to: to, days: reportSpanDays(from, to) };
}
function reportUtcWindow(range) {
  return { start: reportAddDays(range.from, -1) + 'T00:00:00.000Z', end: reportAddDays(range.to, 2) + 'T00:00:00.000Z' };
}
function reportInRange(ms, range) { if (!isFinite(ms)) return false; const d = reportDay(ms); return d >= range.from && d <= range.to; }
// One bar per hour for a single day, per day up to ~3 months, per month beyond that.
function reportBuckets(range) {
  const out = [];
  if (range.from === range.to) {
    for (let h = 0; h < 24; h++) out.push({ key: String(h).padStart(2, '0'), label: String(h).padStart(2, '0') + ':00' });
    return { group: 'hour', buckets: out };
  }
  if (range.days <= 92) {
    for (let d = range.from; d <= range.to; d = reportAddDays(d, 1)) out.push({ key: d, label: d });
    return { group: 'day', buckets: out };
  }
  let ym = range.from.slice(0, 7);
  const last = range.to.slice(0, 7);
  while (ym <= last) {
    out.push({ key: ym, label: ym });
    const y = Number(ym.slice(0, 4));
    const m = Number(ym.slice(5, 7));
    ym = m === 12 ? (y + 1) + '-01' : y + '-' + String(m + 1).padStart(2, '0');
  }
  return { group: 'month', buckets: out };
}
function reportBucketKey(ms, group) {
  if (group === 'hour') return reportHourFmt.format(new Date(ms)).slice(0, 2);
  const d = reportDay(ms);
  return group === 'month' ? d.slice(0, 7) : d;
}
// First recorded event per log (Cairo date), so pages can say "no data before …".
function reportTrackingSince() {
  const first = function (table) { const r = db.prepare('SELECT MIN(created_at) AS m FROM ' + table).get(); return r && r.m ? reportDay(reportMs(r.m)) : null; };
  return { views: first('view_events'), engagements: first('engagement_events'), searches: first('search_events') };
}

// Dealer: Leads — views and engagement clicks per bucket over a Cairo-date range (own dealership).
const LEAD_TYPES = ['views', 'whatsapp', 'call', 'message', 'share', 'website'];
app.get('/api/dealer/leads', requireDealer, function (req, res) {
  const range = parseReportRange(req.query);
  if (range.error) return res.status(400).json({ error: range.error });
  const win = reportUtcWindow(range);
  const b = reportBuckets(range);
  const index = {};
  b.buckets.forEach(function (x, i) { index[x.key] = i; });
  const series = {};
  const totals = {};
  LEAD_TYPES.forEach(function (t) { series[t] = b.buckets.map(function () { return 0; }); totals[t] = 0; });
  const add = function (type, ts) {
    const ms = reportMs(ts);
    if (!reportInRange(ms, range)) return;
    const i = index[reportBucketKey(ms, b.group)];
    if (i == null || !series[type]) return;
    series[type][i] += 1;
    totals[type] += 1;
  };
  db.prepare('SELECT created_at FROM view_events WHERE dealership_id = ? AND created_at >= ? AND created_at < ?')
    .all(req.dealership.id, win.start, win.end).forEach(function (r) { add('views', r.created_at); });
  db.prepare('SELECT event_type, created_at FROM engagement_events WHERE dealership_id = ? AND created_at >= ? AND created_at < ?')
    .all(req.dealership.id, win.start, win.end).forEach(function (r) { add(r.event_type, r.created_at); });
  res.set('Cache-Control', 'no-store');
  return res.json({
    from: range.from, to: range.to, days: range.days, group: b.group,
    buckets: b.buckets, series: series, totals: totals,
    tracking_since: reportTrackingSince()
  });
});

// Dealer: period report — views, new inquiries (conversations started), cars added (published) and cars sold in a
// Cairo-date range, each compared with the previous period of the same length (own dealership).
app.get('/api/dealer/period-report', requireDealer, function (req, res) {
  const range = parseReportRange(req.query);
  if (range.error) return res.status(400).json({ error: range.error });
  const prev = { from: reportAddDays(range.from, -range.days), to: reportAddDays(range.from, -1) };
  prev.days = range.days;
  const win = reportUtcWindow({ from: prev.from, to: range.to });
  const id = req.dealership.id;
  const tally = function (timestamps) {
    const out = { current: 0, previous: 0 };
    timestamps.forEach(function (ts) {
      const ms = reportMs(ts);
      if (reportInRange(ms, range)) out.current += 1;
      else if (reportInRange(ms, prev)) out.previous += 1;
    });
    out.change_pct = out.previous > 0 ? Math.round(((out.current - out.previous) / out.previous) * 100) : null;
    return out;
  };
  const col = function (rows, key) { return rows.map(function (r) { return r[key]; }); };
  const views = tally(col(db.prepare('SELECT created_at FROM view_events WHERE dealership_id = ? AND created_at >= ? AND created_at < ?').all(id, win.start, win.end), 'created_at'));
  // conversations.created_at is SQLite 'YYYY-MM-DD HH:MM:SS' (UTC): compare through datetime().
  const inquiries = tally(col(db.prepare('SELECT created_at FROM conversations WHERE dealership_id = ? AND datetime(created_at) >= datetime(?) AND datetime(created_at) < datetime(?)').all(id, win.start, win.end), 'created_at'));
  const added = tally(col(db.prepare('SELECT published_at FROM vehicles WHERE dealership_id = ? AND published_at IS NOT NULL AND published_at >= ? AND published_at < ?').all(id, win.start, win.end), 'published_at'));
  const sold = tally(col(db.prepare('SELECT sold_at FROM vehicles WHERE dealership_id = ? AND sold_at IS NOT NULL AND sold_at >= ? AND sold_at < ?').all(id, win.start, win.end), 'sold_at'));
  const since = reportTrackingSince();
  res.set('Cache-Control', 'no-store');
  return res.json({
    from: range.from, to: range.to, days: range.days,
    previous: { from: prev.from, to: prev.to },
    metrics: { views: views, inquiries: inquiries, cars_added: added, cars_sold: sold },
    // View history only starts when view logging began; earlier days count as zero.
    views_tracked_since: since.views,
    views_partial: !since.views || prev.from < since.views
  });
});

// Dealer: Archive view — every sold or archived car (own dealership), for grouping by the year it sold.
// days_to_sell counts from listing (published_at, else created_at) to sold_at, like insights.
app.get('/api/dealer/archive', requireDealer, function (req, res) {
  const DAY = 24 * 60 * 60 * 1000;
  const rows = db
    .prepare(
      `SELECT v.id, v.year, v.make, v.model, v.trim, v.price, v.mileage, v.status, v.published_at, v.created_at, v.updated_at,
              v.sold_at, v.purchase_date, p.url AS primary_photo_url
       FROM vehicles v
       LEFT JOIN vehicle_photos p ON p.vehicle_id = v.id AND p.is_primary = 1
       WHERE v.dealership_id = ? AND (v.status = 'sold' OR v.status = 'archived')
       ORDER BY COALESCE(v.sold_at, v.updated_at, v.created_at) DESC, v.id DESC`
    )
    .all(req.dealership.id)
    .map(function (v) {
      const listed = v.published_at || v.created_at;
      const soldMs = v.sold_at ? Date.parse(v.sold_at) : NaN;
      const listedMs = Date.parse(listed);
      return {
        id: v.id, year: v.year, make: v.make, model: v.model, trim: v.trim, price: v.price, mileage: v.mileage,
        status: v.status, primary_photo_url: v.primary_photo_url || null,
        listed_at: v.published_at || null,
        sold_at: v.sold_at || null,
        archived_at: v.status === 'archived' ? (v.updated_at || null) : null,
        purchase_date: v.purchase_date || null,
        days_to_sell: isFinite(soldMs) && isFinite(listedMs) ? Math.max(0, Math.round((soldMs - listedMs) / DAY)) : null
      };
    });
  res.set('Cache-Control', 'no-store');
  return res.json({ vehicles: rows });
});

// Dealer: full inventory (every status) as CSV. Own dealership only.
function csvCell(value) {
  if (value == null) return '';
  let s = String(value);
  // Spreadsheet formula injection: text starting with = + - @ (or tab / CR) is prefixed so it stays text.
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) || /^\s|\s$/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
app.get('/api/dealer/inventory.csv', requireDealer, function (req, res) {
  const DAY = 24 * 60 * 60 * 1000;
  const since30 = new Date(Date.now() - ENGAGEMENT_WINDOW_MS).toISOString();
  const rows = db
    .prepare(
      `SELECT v.id, v.status, v.car_condition, v.make, v.model, v.year, v.trim, v.mileage, v.price, v.body_type, v.transmission,
              v.fuel_type, v.exterior_color, v.interior_color, v.purchase_date, v.published_at, v.sold_at,
              COALESCE(v.views, 0) AS views, COALESCE(v.trust_score, 0) AS trust_score,
              (SELECT COUNT(*) FROM vehicle_features vf WHERE vf.vehicle_id = v.id) AS features_count,
              (SELECT COUNT(*) FROM engagement_events e WHERE e.vehicle_id = v.id AND e.created_at >= ?) AS engagements_30d
       FROM vehicles v
       WHERE v.dealership_id = ?
       ORDER BY v.id ASC`
    )
    .all(since30, req.dealership.id);
  const header = ['id', 'status', 'condition', 'make', 'model', 'year', 'trim', 'mileage_km', 'price_egp', 'body_type', 'transmission',
    'fuel', 'exterior_color', 'interior_color', 'features_count', 'purchase_date', 'listed_date', 'sold_date', 'days_to_sell',
    'views', 'engagements_30d', 'trust_score'];
  const day = function (iso) { return iso ? String(iso).slice(0, 10) : ''; };
  const lines = [header.join(',')];
  rows.forEach(function (v) {
    const listedMs = Date.parse(v.published_at);
    const soldMs = Date.parse(v.sold_at);
    const daysToSell = v.status === 'sold' || (v.sold_at && v.status === 'archived')
      ? (isFinite(listedMs) && isFinite(soldMs) ? Math.max(0, Math.round((soldMs - listedMs) / DAY)) : '')
      : '';
    lines.push([
      v.id, v.status, v.car_condition === 'new' ? 'new' : 'used', v.make || '', v.model || '', v.year || '', v.trim || '',
      v.mileage != null ? Number(v.mileage) : '', Number(v.price) > 0 ? Math.round(Number(v.price) / 100) : '',
      v.body_type || '', v.transmission || '', v.fuel_type || '', v.exterior_color || '', v.interior_color || '',
      Number(v.features_count) || 0, day(v.purchase_date), day(v.published_at), day(v.sold_at), daysToSell,
      Number(v.views) || 0, Number(v.engagements_30d) || 0, Number(v.trust_score) || 0
    ].map(csvCell).join(','));
  });
  const filename = 'carfox-inventory-' + new Date().toISOString().slice(0, 10) + '.csv';
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', 'attachment; filename="' + filename + '"');
  res.set('Cache-Control', 'no-store');
  // BOM so Excel opens Arabic / non-ASCII text correctly; CRLF line endings per RFC 4180.
  return res.send('\uFEFF' + lines.join('\r\n') + '\r\n');
});

// Dealer: inventory insights (rule-based, from the dealer's own listings, views, engagements, sales)
app.get('/api/dealer/insights', requireDealer, function (req, res) {
  const dealershipId = req.dealership.id;
  const now = Date.now();
  const DAY = 24 * 60 * 60 * 1000;
  const since30 = new Date(now - 30 * DAY).toISOString();
  const days = function (fromIso, toMs) {
    const t = Date.parse(fromIso);
    return isFinite(t) ? Math.max(0, Math.round((toMs - t) / DAY)) : null;
  };

  const engagementByVehicle = {};
  db.prepare(
    'SELECT vehicle_id, COUNT(*) AS c FROM engagement_events WHERE dealership_id = ? AND created_at >= ? AND vehicle_id IS NOT NULL GROUP BY vehicle_id'
  ).all(dealershipId, since30).forEach(function (r) { engagementByVehicle[r.vehicle_id] = r.c; });

  const vehicles = db
    .prepare(
      `SELECT v.id, v.year, v.make, v.model, v.body_type, v.price, v.status, COALESCE(v.views, 0) AS views,
              v.published_at, v.created_at, v.sold_at, v.purchase_date, p.url AS primary_photo_url, COALESCE(v.trust_score, 0) AS trust_score, v.value_rating, v.value_pct, v.value_median, v.value_comparables
       FROM vehicles v
       LEFT JOIN vehicle_photos p ON p.vehicle_id = v.id AND p.is_primary = 1
       WHERE v.dealership_id = ? AND v.status IN ('active', 'paused', 'sold')`
    )
    .all(dealershipId)
    .map(function (v) {
      const listedSince = v.published_at || v.created_at;
      // Days in stock count from the purchase date when the dealer entered one, else from listing.
      const stockSince = v.purchase_date || listedSince;
      return {
        id: v.id, year: v.year, make: v.make, model: v.model, body_type: v.body_type, price: v.price,
        status: v.status, views: v.views, primary_photo_url: v.primary_photo_url || null,
        listed_since: listedSince,
        days_listed: days(listedSince, now),
        days_in_stock: days(stockSince, v.status === 'sold' && v.sold_at ? Date.parse(v.sold_at) : now),
        stock_from: v.purchase_date ? 'purchase' : 'listing',
        sold_at: v.sold_at || null,
        days_to_sell: v.status === 'sold' && v.sold_at ? days(listedSince, Date.parse(v.sold_at)) : null,
        engagements_30d: engagementByVehicle[v.id] || 0
      };
    });

  const active = vehicles.filter(function (v) { return v.status === 'active'; });

  // 1. Stale stock: in stock 30+ days (purchase date when known, else listing date), oldest first
  const stale = active
    .filter(function (v) { return v.days_in_stock != null && v.days_in_stock >= 30; })
    .sort(function (a, b) { return b.days_in_stock - a.days_in_stock; });

  // 2. Best performers: views + engagements (30d) across live listings and recent sales
  const best = vehicles
    .filter(function (v) { return v.status === 'active' || (v.status === 'sold' && v.sold_at && v.sold_at >= since30); })
    .map(function (v) { return Object.assign({}, v, { score: v.views + v.engagements_30d }); })
    .filter(function (v) { return v.score > 0; })
    .sort(function (a, b) { return b.score - a.score; })
    .slice(0, 5);

  // 3. Sales summary: last 6 months + days-to-sell
  const sold = vehicles.filter(function (v) { return v.status === 'sold' && v.sold_at; });
  const months = [];
  const base = new Date(now);
  for (let i = 5; i >= 0; i--) {
    const d = new Date(base.getFullYear(), base.getMonth() - i, 1);
    const key = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
    months.push({ key: key, label: d.toLocaleString('en', { month: 'short' }), sold: 0 });
  }
  sold.forEach(function (v) {
    const key = v.sold_at.slice(0, 7);
    const m = months.find(function (x) { return x.key === key; });
    if (m) m.sold += 1;
  });
  const sold6m = months.reduce(function (s, m) { return s + m.sold; }, 0);
  const withDays = sold.filter(function (v) { return v.days_to_sell != null; });
  const avg = function (arr) { return arr.length ? Math.round(arr.reduce(function (s, x) { return s + x; }, 0) / arr.length) : null; };
  const enoughHistory = sold.length >= 3;
  const byMakeMap = {};
  withDays.forEach(function (v) {
    const k = v.make || 'Unknown';
    (byMakeMap[k] = byMakeMap[k] || []).push(v.days_to_sell);
  });
  const byMake = Object.keys(byMakeMap).map(function (make) {
    return { make: make, count: byMakeMap[make].length, avg_days: avg(byMakeMap[make]) };
  }).sort(function (a, b) { return a.avg_days - b.avg_days; });

  // 4. Restock hints: fastest make+model with repeat sales; slow movers grouped by body type
  const byModelMap = {};
  withDays.forEach(function (v) {
    const k = [v.make, v.model].filter(Boolean).join(' ') || 'Unknown';
    (byModelMap[k] = byModelMap[k] || []).push(v.days_to_sell);
  });
  const fast = Object.keys(byModelMap)
    .map(function (label) { return { label: label, count: byModelMap[label].length, avg_days: avg(byModelMap[label]) }; })
    .filter(function (x) { return x.count >= 2; })
    .sort(function (a, b) { return a.avg_days - b.avg_days || b.count - a.count; })
    .slice(0, 3);
  const slowMap = {};
  active.filter(function (v) { return v.days_in_stock != null && v.days_in_stock >= 45; }).forEach(function (v) {
    const label = v.body_type ? (v.body_type === 'Other' ? 'other cars' : v.body_type + 's') : (v.make ? v.make + ' cars' : 'cars');
    const g = (slowMap[label] = slowMap[label] || { label: label, count: 0, oldest_days: 0 });
    g.count += 1;
    g.oldest_days = Math.max(g.oldest_days, v.days_in_stock);
  });
  const slow = Object.keys(slowMap).map(function (k) { return slowMap[k]; })
    .sort(function (a, b) { return b.count - a.count || b.oldest_days - a.oldest_days; });

  const pick = function (v) {
    return {
      id: v.id, year: v.year, make: v.make, model: v.model, body_type: v.body_type, price: v.price, status: v.status,
      primary_photo_url: v.primary_photo_url, views: v.views, engagements_30d: v.engagements_30d,
      days_listed: v.days_listed, days_in_stock: v.days_in_stock, stock_from: v.stock_from, score: v.score
    };
  };

  return res.json({
    generated_at: new Date(now).toISOString(),
    summary: { active_listings: active.length, stale_count: stale.length, sold_6m: sold6m, sold_total: sold.length },
    stale: stale.map(pick),
    best: best.map(pick),
    sales: { enough_history: enoughHistory, months: months, avg_days_overall: enoughHistory ? avg(withDays.map(function (v) { return v.days_to_sell; })) : null, by_make: enoughHistory ? byMake : [] },
    hints: { enough_history: enoughHistory, fast: enoughHistory ? fast : [], slow: slow }
  });
});

// Dealer: create vehicle (approved dealers only) — legacy one-shot create
app.post('/api/vehicles', requireDealer, dealerSuspendedGuard, function (req, res) {
  const b = req.body || {};
  const chassisRaw = String(b.chassis_number != null ? b.chassis_number : b.vin || '').trim();
  const vin = chassisRaw ? chassisRaw.toUpperCase() : '';
  const year = Number(b.year);
  const make = String(b.make || '').trim();
  const model = String(b.model || '').trim();
  const trim = b.trim != null ? String(b.trim).trim() : null;
  const mileage = b.mileage == null || b.mileage === '' ? null : Number(b.mileage);
  const price = Number(b.price);
  const body_type = b.body_type != null ? String(b.body_type).trim() : null;
  const transmission = b.transmission != null ? String(b.transmission).trim() : null;
  const fuel_type = b.fuel_type != null ? String(b.fuel_type).trim() : null;
  const exterior_color = b.exterior_color != null ? String(b.exterior_color).trim() : null;
  const interior_color = b.interior_color != null ? String(b.interior_color).trim() : null;
  const description = b.description != null ? String(b.description).trim() : null;
  const carCondition = String(b.condition || '').trim().toLowerCase() === 'new' ? 'new' : 'used';
  const status = (String(b.status || 'draft').trim().toLowerCase() === 'active') ? 'active' : 'draft';

  if (vin && !/^[A-Z0-9]{1,17}$/i.test(vin)) {
    return res.status(400).json({ error: 'chassis_number must be alphanumeric, up to 17 characters' });
  }
  if (!year || isNaN(year)) return res.status(400).json({ error: 'year is required' });
  const thisYear = new Date().getFullYear();
  if (year < 1900 || year > thisYear + 1) return res.status(400).json({ error: 'year is out of range' });
  if (!make) return res.status(400).json({ error: 'make is required' });
  if (!model) return res.status(400).json({ error: 'model is required' });
  if (!Number.isInteger(price) || price <= 0) return res.status(400).json({ error: 'price must be a positive integer (cents)' });
  if (mileage != null && (!Number.isInteger(mileage) || mileage < 0)) return res.status(400).json({ error: 'mileage must be a non-negative integer' });

  if (status === 'active') {
    const limitErr = listingLimitError(req.dealership.id, 0);
    if (limitErr) return res.status(403).json(limitErr);
  }

  const createdAt = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT INTO vehicles (
      dealership_id, vin, year, make, model, trim, mileage, price,
      body_type, transmission, fuel_type, exterior_color, interior_color, description,
      status, created_at, car_condition
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  try {
    const info = stmt.run(
      req.dealership.id, vin, year, make, model, trim, mileage ?? 0, price,
      body_type, transmission, fuel_type, exterior_color, interior_color, description,
      status, createdAt, carCondition
    );
    const row = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(info.lastInsertRowid);
    return res.status(201).json({ vehicle: row });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: 'Could not create vehicle' });
  }
});

// 403 payload when a dealer tries to change the status of a listing an admin paused.
function adminPausedError(vehicle) {
  if (!vehicle || !Number(vehicle.admin_paused)) return null;
  return {
    error: 'This listing was paused by CarFox' + (vehicle.admin_pause_reason ? ': ' + vehicle.admin_pause_reason : '') +
      '. Fix the issue and contact support to have it reviewed and republished.',
    code: 'ADMIN_PAUSED',
    reason: vehicle.admin_pause_reason || null
  };
}

// True when the request carries a valid admin session (used to let admins preview hidden listings on the public
// pages). The admin token travels in its own X-Carfox-Admin header so the page's Authorization header can keep
// carrying the visitor's buyer/dealer session.
function requestIsAdmin(req) {
  const token = String(req.headers['x-carfox-admin'] || '').trim();
  if (!token) return false;
  try {
    const decoded = jwt.verify(token, JWT_SECRET, { audience: ADMIN_AUDIENCE });
    const user = db.prepare('SELECT role, password_changed_at FROM users WHERE id = ?').get(decoded.sub);
    if (user && user.password_changed_at && Number(decoded.iat || 0) < Number(user.password_changed_at)) return false;
    return !!user && user.role === 'admin';
  } catch (_) {
    return false;
  }
}

function vehicleTitle(v) {
  return [v.year, v.make, v.model].filter(Boolean).join(' ') + (v.trim ? ' ' + v.trim : '');
}

// Hard-delete a vehicle: photos from R2, then every child row, then the vehicle. No transaction (Turso).
async function hardDeleteVehicle(vehicleId) {
  const photos = db.prepare('SELECT id, url FROM vehicle_photos WHERE vehicle_id = ?').all(vehicleId);
  let photosDeleted = 0;
  for (const p of photos) {
    const key = publicUrlToKey(p.url);
    if (r2Configured() && key) {
      try { await r2.send(new DeleteObjectCommand({ Bucket: r2Bucket, Key: key })); photosDeleted++; }
      catch (e) { console.error('R2 delete failed for', key, e && e.message); }
    }
  }
  db.prepare('DELETE FROM vehicle_photos WHERE vehicle_id = ?').run(vehicleId);
  db.prepare('DELETE FROM vehicle_verifications WHERE vehicle_id = ?').run(vehicleId);
  db.prepare('DELETE FROM vehicle_features WHERE vehicle_id = ?').run(vehicleId);
  db.prepare('DELETE FROM saved_cars WHERE vehicle_id = ?').run(vehicleId);
  db.prepare('DELETE FROM inquiries WHERE vehicle_id = ?').run(vehicleId);
  db.prepare('UPDATE engagement_events SET vehicle_id = NULL WHERE vehicle_id = ?').run(vehicleId);
  db.prepare('DELETE FROM listing_reports WHERE vehicle_id = ?').run(vehicleId);
  db.prepare('UPDATE conversations SET vehicle_id = NULL WHERE vehicle_id = ?').run(vehicleId);
  db.prepare('DELETE FROM vehicles WHERE id = ?').run(vehicleId);
  return { photos: photos.length, photos_deleted_from_r2: photosDeleted };
}

function getDealerVehicle(vehicleId, dealershipId) {
  return db
    .prepare('SELECT id, dealership_id FROM vehicles WHERE id = ? AND dealership_id = ?')
    .get(vehicleId, dealershipId);
}

function publicUrlToKey(url) {
  const base = String(r2PublicUrl || '').replace(/\/$/, '');
  const u = String(url || '').trim();
  if (base && u.startsWith(base + '/')) {
    return u.slice(base.length + 1);
  }
  try {
    const parsed = new URL(u);
    return parsed.pathname.replace(/^\//, '');
  } catch (_) {
    return null;
  }
}

function r2Configured() {
  return Boolean(
    process.env.R2_ENDPOINT &&
      process.env.R2_ACCESS_KEY_ID &&
      process.env.R2_SECRET_ACCESS_KEY &&
      r2Bucket &&
      r2PublicUrl
  );
}

app.post(
  '/api/vehicles/:id/photos',
  requireDealer,
  dealerSuspendedGuard,
  function (req, res, next) {
    photoUpload.single('photo')(req, res, function (err) {
      if (err) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(400).json({ error: 'Photo must be 10 MB or smaller' });
        }
        return res.status(400).json({ error: err.message || 'Invalid file' });
      }
      return next();
    });
  },
  async function (req, res) {
    if (!r2Configured()) {
      return res.status(503).json({ error: 'Photo storage is not configured' });
    }
    const vehicleId = Number(req.params.id);
    if (!vehicleId) return res.status(400).json({ error: 'Invalid vehicle id' });
    const vehicle = getDealerVehicle(vehicleId, req.dealership.id);
    if (!vehicle) return res.status(403).json({ error: 'Forbidden' });
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({ error: 'Photo file is required' });
    }

    let jpegBuffer;
    try {
      jpegBuffer = await sharp(req.file.buffer)
        .rotate()
        .resize({ width: 1600, withoutEnlargement: true })
        .jpeg({ quality: 82 })
        .toBuffer();
    } catch (e) {
      console.error(e);
      return res.status(400).json({ error: 'Could not process image' });
    }

    const key =
      'vehicles/' +
      vehicleId +
      '/' +
      Date.now() +
      '-' +
      Math.random().toString(36).slice(2, 10) +
      '.jpg';
    const publicBase = String(r2PublicUrl).replace(/\/$/, '');

    try {
      await r2.send(
        new PutObjectCommand({
          Bucket: r2Bucket,
          Key: key,
          Body: jpegBuffer,
          ContentType: 'image/jpeg',
        })
      );
    } catch (e) {
      console.error(
        'R2 PutObject failed — vehicleId:',
        vehicleId,
        'bucket:',
        r2Bucket,
        'key:',
        key,
        'name:',
        e && e.name,
        'message:',
        e && e.message,
        'code:',
        e && e.Code,
        'statusCode:',
        e && e.$metadata && e.$metadata.httpStatusCode,
        'stack:',
        e && e.stack
      );
      const detail = e && e.message ? String(e.message) : 'Unknown R2 error';
      return res.status(502).json({
        error: 'Could not upload photo to storage',
        detail: detail
      });
    }

    const url = publicBase + '/' + key;
    const maxOrderRow = db
      .prepare('SELECT COALESCE(MAX(display_order), -1) AS max_order FROM vehicle_photos WHERE vehicle_id = ?')
      .get(vehicleId);
    const displayOrder = (maxOrderRow && maxOrderRow.max_order != null ? maxOrderRow.max_order : -1) + 1;
    const countRow = db
      .prepare('SELECT COUNT(*) AS c FROM vehicle_photos WHERE vehicle_id = ?')
      .get(vehicleId);
    const isPrimary = countRow && countRow.c === 0 ? 1 : 0;

    const info = db
      .prepare(
        'INSERT INTO vehicle_photos (vehicle_id, url, display_order, is_primary) VALUES (?, ?, ?, ?)'
      )
      .run(vehicleId, url, displayOrder, isPrimary);
    clearTrustFactorsForFields(vehicleId, ['photos']);
    recomputeTrustScore(vehicleId);
    const photo = db.prepare('SELECT * FROM vehicle_photos WHERE id = ?').get(info.lastInsertRowid);
    return res.status(201).json({ photo: photo });
  }
);

// Dealer: replace the feature set of a listing. Additive info only: no trust factor is cleared.
app.put('/api/vehicles/:id/features', requireDealer, dealerSuspendedGuard, function (req, res) {
  const vehicleId = Number(req.params.id);
  if (!vehicleId) return res.status(400).json({ error: 'Invalid vehicle id' });
  const vehicle = getDealerVehicle(vehicleId, req.dealership.id);
  if (!vehicle) return res.status(403).json({ error: 'Forbidden' });
  const body = req.body || {};
  if (!Array.isArray(body.feature_ids)) return res.status(400).json({ error: 'feature_ids must be an array' });
  const wanted = parseFeatureIdList(body.feature_ids);
  if (wanted.length !== body.feature_ids.length) return res.status(400).json({ error: 'feature_ids must be positive integers' });
  const current = getVehicleFeatureIds(vehicleId);
  for (let i = 0; i < wanted.length; i++) {
    const f = db.prepare('SELECT id, active FROM features WHERE id = ?').get(wanted[i]);
    if (!f) return res.status(400).json({ error: 'Unknown feature id ' + wanted[i] });
    // Deactivated features stay on listings that already have them but cannot be newly added.
    if (!Number(f.active) && current.indexOf(wanted[i]) === -1) return res.status(400).json({ error: 'Feature ' + wanted[i] + ' is no longer available' });
  }
  db.prepare('DELETE FROM vehicle_features WHERE vehicle_id = ?').run(vehicleId);
  const ins = db.prepare('INSERT INTO vehicle_features (vehicle_id, feature_id) VALUES (?, ?)');
  wanted.forEach(function (id) { ins.run(vehicleId, id); });
  touchVehicleUpdatedAt(vehicleId);
  return res.json({ feature_ids: getVehicleFeatureIds(vehicleId), features: getVehicleFeatures(vehicleId) });
});

app.delete(
  '/api/vehicles/:vehicleId/photos/:photoId',
  requireDealer,
  dealerSuspendedGuard,
  async function (req, res) {
    const vehicleId = Number(req.params.vehicleId);
    const photoId = Number(req.params.photoId);
    if (!vehicleId || !photoId) return res.status(400).json({ error: 'Invalid id' });
    const vehicle = getDealerVehicle(vehicleId, req.dealership.id);
    if (!vehicle) return res.status(403).json({ error: 'Forbidden' });

    const photo = db
      .prepare('SELECT * FROM vehicle_photos WHERE id = ? AND vehicle_id = ?')
      .get(photoId, vehicleId);
    if (!photo) return res.status(404).json({ error: 'Photo not found' });

    const key = publicUrlToKey(photo.url);
    if (r2Configured() && key) {
      try {
        await r2.send(new DeleteObjectCommand({ Bucket: r2Bucket, Key: key }));
      } catch (e) {
        console.error(e);
      }
    }

    const wasPrimary = photo.is_primary === 1;
    db.prepare('DELETE FROM vehicle_photos WHERE id = ?').run(photoId);
    clearTrustFactorsForFields(vehicleId, ['photos']);
    recomputeTrustScore(vehicleId);

    if (wasPrimary) {
      const nextPhoto = db
        .prepare(
          'SELECT id FROM vehicle_photos WHERE vehicle_id = ? ORDER BY display_order ASC, id ASC LIMIT 1'
        )
        .get(vehicleId);
      if (nextPhoto) {
        db.prepare('UPDATE vehicle_photos SET is_primary = 0 WHERE vehicle_id = ?').run(vehicleId);
        db.prepare('UPDATE vehicle_photos SET is_primary = 1 WHERE id = ?').run(nextPhoto.id);
      }
    }

    return res.status(204).send();
  }
);

app.patch('/api/vehicles/:vehicleId/photos/reorder', requireDealer, dealerSuspendedGuard, function (req, res) {
  const vehicleId = Number(req.params.vehicleId);
  if (!vehicleId) return res.status(400).json({ error: 'Invalid vehicle id' });
  const vehicle = getDealerVehicle(vehicleId, req.dealership.id);
  if (!vehicle) return res.status(403).json({ error: 'Forbidden' });

  const photoIds = req.body && Array.isArray(req.body.photo_ids) ? req.body.photo_ids : null;
  if (!photoIds || photoIds.length === 0) {
    return res.status(400).json({ error: 'photo_ids array is required' });
  }

  const ids = photoIds.map(function (id) {
    return Number(id);
  });
  if (ids.some(function (id) {
    return !id;
  })) {
    return res.status(400).json({ error: 'photo_ids must be valid numbers' });
  }

  const existing = db
    .prepare('SELECT id FROM vehicle_photos WHERE vehicle_id = ?')
    .all(vehicleId)
    .map(function (row) {
      return row.id;
    });
  if (ids.length !== existing.length) {
    return res.status(400).json({ error: 'photo_ids must include every photo for this vehicle' });
  }
  const existingSet = new Set(existing);
  for (let i = 0; i < ids.length; i++) {
    if (!existingSet.has(ids[i])) {
      return res.status(400).json({ error: 'Invalid photo id in photo_ids' });
    }
  }

  const updateOrder = db.prepare(
    'UPDATE vehicle_photos SET display_order = ?, is_primary = ? WHERE id = ? AND vehicle_id = ?'
  );
  // Sequential updates (Turso-compatible; no explicit transaction)
  db.prepare('UPDATE vehicle_photos SET is_primary = 0 WHERE vehicle_id = ?').run(vehicleId);
  ids.forEach(function (id, index) {
    updateOrder.run(index, index === 0 ? 1 : 0, id, vehicleId);
  });

  const photos = db
    .prepare(
      'SELECT * FROM vehicle_photos WHERE vehicle_id = ? ORDER BY display_order ASC, id ASC'
    )
    .all(vehicleId);
  return res.json({ photos: photos });
});

// ---- Listing reports ----
const REPORT_REASONS = {
  scam: 'Scam or fraud',
  misleading: 'Wrong or misleading details',
  sold: 'Car is already sold',
  duplicate: 'Duplicate listing',
  offensive: 'Offensive or inappropriate content',
  other: 'Something else'
};
const REPORT_WINDOW_MS = 60 * 60 * 1000;
const reportHits = new Map(); // ip -> [timestamps] (5 reports per IP per hour)
function reportRateLimited(ip) {
  const now = Date.now();
  const recent = (reportHits.get(ip) || []).filter(function (t) { return now - t < REPORT_WINDOW_MS; });
  reportHits.set(ip, recent);
  return recent.length >= 5;
}
// Optional reporter session (buyer/dealer site token); reports work signed out too.
function optionalSiteUser(req) {
  const parts = String(req.headers.authorization || '').split(' ');
  if (parts[0] !== 'Bearer' || !parts[1]) return null;
  try {
    const decoded = verifySiteToken(parts[1]);
    return db.prepare('SELECT id, email FROM users WHERE id = ?').get(decoded.sub) || null;
  } catch (_) { return null; }
}

app.post('/api/cars/:id/report', function (req, res) {
  const vehicleId = parseInt(req.params.id, 10);
  const body = req.body || {};
  const reason = String(body.reason || '').trim();
  const details = String(body.details || '').replace(/\r\n/g, '\n').trim();
  const reporterUser = optionalSiteUser(req);
  const email = normalizeEmail(body.email || (reporterUser && reporterUser.email) || '');
  if (!vehicleId) return res.status(404).json({ error: 'Listing not found' });
  if (!REPORT_REASONS[reason]) return res.status(400).json({ error: 'Please choose a reason.' });
  if (details.length > 1000) return res.status(400).json({ error: 'Please keep the details under 1000 characters.' });
  if (reason === 'other' && details.length < 10) return res.status(400).json({ error: 'Please tell us what is wrong (at least 10 characters).' });
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Please enter a valid email or leave it empty.' });

  const vehicle = db.prepare(
    "SELECT v.id, v.year, v.make, v.model, v.trim, d.business_name FROM vehicles v INNER JOIN dealerships d ON d.id = v.dealership_id " +
    "WHERE v.id = ? AND d.status = 'approved' AND COALESCE(d.suspended, 0) = 0 AND v.status IN ('active', 'sold')"
  ).get(vehicleId);
  if (!vehicle) return res.status(404).json({ error: 'Listing not found' });

  const ip = req.ip || 'unknown';
  if (reportRateLimited(ip)) return res.status(429).json({ error: 'You have sent several reports recently. Please try again later.' });
  const dup = db.prepare(
    "SELECT id FROM listing_reports WHERE vehicle_id = ? AND status = 'open' AND (reporter_ip = ? OR (? != '' AND reporter_email = ?))"
  ).get(vehicleId, ip, email, email);
  if (dup) return res.json({ ok: true, duplicate: true });

  const now = new Date().toISOString();
  const info = db.prepare(
    'INSERT INTO listing_reports (vehicle_id, reason, details, reporter_email, reporter_user_id, reporter_ip, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(vehicleId, reason, details || null, email || null, reporterUser ? reporterUser.id : null, ip, 'open', now);
  reportHits.get(ip).push(Date.now());

  sendListingReportEmail({
    reportId: Number(info.lastInsertRowid),
    vehicleId: vehicleId,
    carTitle: [vehicle.year, vehicle.make, vehicle.model, vehicle.trim].filter(Boolean).join(' '),
    dealerName: vehicle.business_name,
    reason: REPORT_REASONS[reason],
    details: details,
    email: email
  }).catch(function (e) { console.error('Report email failed:', e && e.message); });
  return res.status(201).json({ ok: true });
});

// Admin notification for a new report: ADMIN_NOTIFY_EMAIL (comma-separated). Not set -> no email (the report
// still shows on /admin/reports.html). Never mailed to seed/placeholder admin addresses.
async function sendListingReportEmail(r) {
  const to = String(process.env.ADMIN_NOTIFY_EMAIL || '').split(',').map(function (x) { return x.trim(); }).filter(Boolean);
  if (!to.length || !process.env.RESEND_API_KEY) return;
  const base = appBaseUrl();
  const listingLink = base ? base + '/cars/' + r.vehicleId : '';
  const adminLink = base ? base + ADMIN_PREFIX + '/reports.html' : '';
  await resend.emails.send({
    from: 'CarFox <noreply@mawtiq.online>',
    to: to,
    subject: 'Listing reported: ' + (r.carTitle || 'listing #' + r.vehicleId) + ' — ' + r.reason,
    html: emailShell(
      'New listing report',
      '<p><strong>Listing:</strong> ' + escapeHtmlForEmail(r.carTitle || '') + ' (Ad #' + r.vehicleId + ')' +
        (r.dealerName ? ' · ' + escapeHtmlForEmail(r.dealerName) : '') + '</p>' +
      '<p><strong>Reason:</strong> ' + escapeHtmlForEmail(r.reason) + '</p>' +
      (r.details ? '<p><strong>Details:</strong><br>' + escapeHtmlForEmail(r.details).replace(/\n/g, '<br>') + '</p>' : '') +
      '<p><strong>Reporter:</strong> ' + escapeHtmlForEmail(r.email || 'anonymous') + '</p>' +
      (listingLink ? '<p><a href="' + listingLink + '">Open the listing</a>' + (adminLink ? ' · <a href="' + adminLink + '">Review in admin</a>' : '') + '</p>' : '')
    )
  });
}

app.get('/api/admin/reports', requireAdmin, function (req, res) {
  const status = String(req.query.status || 'open');
  const where = ['open', 'resolved', 'dismissed'].indexOf(status) !== -1 ? 'WHERE r.status = ?' : '';
  const stmt = db.prepare(
    'SELECT r.id, r.vehicle_id, r.reason, r.details, r.reporter_email, r.status, r.admin_note, r.created_at, r.resolved_at, ' +
    '       v.year, v.make, v.model, v.trim, v.status AS vehicle_status, COALESCE(v.admin_paused, 0) AS admin_paused, ' +
    '       d.id AS dealer_id, d.business_name AS dealer_name, ' +
    '       (SELECT COUNT(*) FROM listing_reports r2 WHERE r2.vehicle_id = r.vehicle_id) AS reports_for_listing ' +
    'FROM listing_reports r LEFT JOIN vehicles v ON v.id = r.vehicle_id LEFT JOIN dealerships d ON d.id = v.dealership_id ' +
    where + ' ORDER BY r.created_at DESC LIMIT 200'
  );
  const rows = where ? stmt.all(status) : stmt.all();
  const counts = {};
  db.prepare('SELECT status, COUNT(*) AS n FROM listing_reports GROUP BY status').all().forEach(function (c) { counts[c.status] = c.n; });
  return res.json({
    reports: rows.map(function (r) {
      return Object.assign({}, r, { reason_label: REPORT_REASONS[r.reason] || r.reason });
    }),
    counts: { open: counts.open || 0, resolved: counts.resolved || 0, dismissed: counts.dismissed || 0 }
  });
});

app.patch('/api/admin/reports/:id', requireAdmin, function (req, res) {
  const id = parseInt(req.params.id, 10);
  const status = String((req.body || {}).status || '');
  const note = String((req.body || {}).note || '').trim().slice(0, 500);
  if (['open', 'resolved', 'dismissed'].indexOf(status) === -1) return res.status(400).json({ error: 'Invalid status' });
  const row = db.prepare('SELECT id FROM listing_reports WHERE id = ?').get(id);
  if (!row) return res.status(404).json({ error: 'Report not found' });
  const closed = status !== 'open';
  db.prepare('UPDATE listing_reports SET status = ?, admin_note = ?, resolved_at = ?, resolved_by = ? WHERE id = ?')
    .run(status, note || null, closed ? new Date().toISOString() : null, closed ? req.user.id : null, id);
  return res.json({ ok: true });
});

// ---- Vehicle history waitlist ("notify me" on report.html) ----
const waitlistHits = new Map(); // ip -> [timestamps], 10 sign-ups per IP per hour
app.post('/api/history-waitlist', function (req, res) {
  const body = req.body || {};
  const user = optionalSiteUser(req);
  const email = normalizeEmail(body.email || (user && user.email) || '');
  const clean = function (v) { return String(v || '').replace(/\s+/g, ' ').trim().slice(0, 60); };
  const brand = clean(body.brand);
  const model = brand ? clean(body.model) : '';
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 200) {
    return res.status(400).json({ error: 'Please enter a valid email address.' });
  }
  const ip = req.ip || 'unknown';
  const now = Date.now();
  const recent = (waitlistHits.get(ip) || []).filter(function (t) { return now - t < 60 * 60 * 1000; });
  if (recent.length >= 10) return res.status(429).json({ error: 'Too many sign-ups from this connection. Please try again later.' });
  recent.push(now);
  waitlistHits.set(ip, recent);
  const info = db.prepare(
    'INSERT OR IGNORE INTO history_waitlist (email, brand, model, user_id, ip, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(email, brand, model, user ? user.id : null, ip, new Date().toISOString());
  return res.status(info.changes ? 201 : 200).json({ ok: true, already: !info.changes });
});

// ---- Public contact details (Become a CarFox dealer page) ----
app.get('/api/site/contact', function (req, res) {
  const email = String(process.env.CARFOX_CONTACT_EMAIL || '').trim();
  res.set('Cache-Control', 'public, max-age=300');
  return res.json({ email: /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ? email : null });
});


// ---- Deploy version + versioned asset URLs ----
// The deploy version is Render's git commit (else the server start time). It is baked into /sw.js (fresh
// worker + cache per deploy) and stamped onto every local /css and /js reference in served HTML
// (`/css/app.css?v=<version>`). The service worker caches by full URL, so on the first page view after a
// deploy — while the previous deploy's worker still controls the page — the new HTML's asset URLs miss its
// cache and come from the network, instead of new HTML being paired with the old stylesheet / scripts.
const SW_VERSION = String(process.env.RENDER_GIT_COMMIT || '').slice(0, 12) || String(Date.now());
const ASSET_REF_RE = /(\s(?:src|href)=")((?:\/|(?:\.\.\/)*)?(?:css|js)\/[^"?#]+\.(?:css|js))"/g;
function versionAssetRefs(html) {
  return html.replace(ASSET_REF_RE, function (_, attr, url) { return attr + url + '?v=' + SW_VERSION + '"'; });
}
// Static .html pages (and directory index.html) go through here so their asset references are versioned;
// everything else falls through to express.static. Cached per file by mtime.
const htmlPageCache = new Map();
function serveVersionedHtml(req, res, next) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  let rel;
  try { rel = decodeURIComponent(req.path); } catch (_) { return next(); }
  if (/\/$/.test(rel)) rel += 'index.html';
  if (!/\.html$/i.test(rel)) return next();
  const file = path.join(__dirname, path.normalize(rel));
  if (file.indexOf(__dirname + path.sep) !== 0) return next();
  let stat;
  try { stat = fs.statSync(file); } catch (_) { return next(); }
  if (!stat.isFile()) return next();
  let hit = htmlPageCache.get(file);
  if (!hit || hit.mtime !== stat.mtimeMs) {
    hit = { mtime: stat.mtimeMs, html: versionAssetRefs(fs.readFileSync(file, 'utf8')) };
    htmlPageCache.set(file, hit);
  }
  res.set('Content-Type', 'text/html; charset=utf-8');
  res.set('Cache-Control', 'no-cache');
  return res.send(hit.html);
}

// ---- /cars/:id with server-rendered social previews (Open Graph + Twitter) ----
// WhatsApp / Facebook / X crawlers don't run JS, so the listing's title, price, photo and summary are written
// into the HTML head here. Hidden / unknown listings get generic CarFox tags (nothing private leaks).
let detailTemplateCache = { mtime: 0, html: '' };
function detailTemplate() {
  const file = path.join(__dirname, 'cars-detail.html');
  const mtime = fs.statSync(file).mtimeMs;
  if (mtime !== detailTemplateCache.mtime) detailTemplateCache = { mtime: mtime, html: versionAssetRefs(fs.readFileSync(file, 'utf8')) };
  return detailTemplateCache.html;
}
function escAttr(v) {
  return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function listingSocialMeta(vehicleId, base) {
  const v = db.prepare(
    "SELECT v.id, v.year, v.make, v.model, v.trim, v.mileage, v.price, v.car_condition, v.transmission, v.fuel_type, v.status, " +
    "       d.business_name, d.governorate, d.city, " +
    "       (SELECT p.url FROM vehicle_photos p WHERE p.vehicle_id = v.id ORDER BY p.is_primary DESC, p.display_order ASC, p.id ASC LIMIT 1) AS photo " +
    "FROM vehicles v INNER JOIN dealerships d ON d.id = v.dealership_id " +
    "WHERE v.id = ? AND d.status = 'approved' AND COALESCE(d.suspended, 0) = 0 AND v.status IN ('active', 'sold')"
  ).get(vehicleId);
  const pageUrl = base + '/cars/' + vehicleId;
  if (!v) {
    return { title: 'CarFox — Verified Dealers Only', description: 'Browse cars from verified dealers across Egypt on CarFox.', url: pageUrl, image: base + '/icons/icon-512.png', alt: 'CarFox', large: false };
  }
  const name = [v.year, v.make, v.model].filter(Boolean).join(' ');
  const price = Number(v.price) > 0 ? Math.round(Number(v.price) / 100).toLocaleString('en-US') + ' EGP' : 'Price on request';
  const title = (v.status === 'sold' ? 'Sold: ' : '') + name + ' – ' + price;
  const km = Number(v.mileage) > 0 ? Number(v.mileage).toLocaleString('en-US') + ' km' : (v.car_condition === 'new' ? 'New' : '');
  const facts = [km, v.governorate || v.city, v.transmission, v.fuel_type].filter(Boolean).join(' · ');
  const description = (facts ? facts + ' — ' : '') + (v.trim ? v.trim + '. ' : '') +
    'Listed by ' + (v.business_name || 'a verified dealer') + ' on CarFox, verified dealers only.';
  let image = v.photo ? String(v.photo) : '/icons/icon-512.png';
  if (image.charAt(0) === '/') image = base + image;
  return { title: title, description: description, url: pageUrl, image: image, alt: name, large: !!v.photo, found: true };
}

app.get('/cars/:id(\\d+)', function (req, res) {
  const base = appBaseUrl() || (req.protocol + '://' + req.get('host'));
  let meta;
  try { meta = listingSocialMeta(parseInt(req.params.id, 10), base); } catch (e) {
    console.error('social meta', e && e.message);
    return res.sendFile(path.join(__dirname, 'cars-detail.html'));
  }
  const tags =
    '<title>' + escAttr(meta.found ? meta.title + ' | CarFox' : meta.title) + '</title>\n' +
    '    <meta name="description" content="' + escAttr(meta.description) + '" />\n' +
    '    <link rel="canonical" href="' + escAttr(meta.url) + '" />\n' +
    '    <meta property="og:type" content="website" />\n' +
    '    <meta property="og:site_name" content="CarFox" />\n' +
    '    <meta property="og:title" content="' + escAttr(meta.title) + '" />\n' +
    '    <meta property="og:description" content="' + escAttr(meta.description) + '" />\n' +
    '    <meta property="og:url" content="' + escAttr(meta.url) + '" />\n' +
    '    <meta property="og:image" content="' + escAttr(meta.image) + '" />\n' +
    '    <meta property="og:image:alt" content="' + escAttr(meta.alt) + '" />\n' +
    '    <meta name="twitter:card" content="' + (meta.large ? 'summary_large_image' : 'summary') + '" />\n' +
    '    <meta name="twitter:title" content="' + escAttr(meta.title) + '" />\n' +
    '    <meta name="twitter:description" content="' + escAttr(meta.description) + '" />\n' +
    '    <meta name="twitter:image" content="' + escAttr(meta.image) + '" />';
  const html = detailTemplate().replace(/<title>[^<]*<\/title>/, function () { return tags; });
  res.set('Content-Type', 'text/html; charset=utf-8');
  res.set('Cache-Control', 'no-cache');
  return res.send(html);
});

// Service worker: the deploy version (SW_VERSION, above) is baked in so every deploy installs a fresh
// worker and cache; the browser must never cache the worker file itself.
app.get('/sw.js', function (req, res) {
  const src = require('fs').readFileSync(require('path').join(__dirname, 'sw.js'), 'utf8');
  res.set('Content-Type', 'application/javascript; charset=utf-8');
  res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.set('Service-Worker-Allowed', '/');
  res.send(src.split('__CACHE_VERSION__').join(SW_VERSION));
});

// The site's static files live in the project root, so the root is served as-is — but never the server
// source, databases (incl. the Turso embedded replica), dependencies, tooling or build inputs.
const PRIVATE_STATIC_RE = /^\/(?:server\.js|package(?:-lock)?\.json|tailwind\.config\.js|new-project\.md|readme\.md|tmp-[^/]*|node_modules|scripts|lib|db|middleware|styles)(?:\/|$)|\.(?:db|db-wal|db-shm|db-info|db-journal|sqlite\d?|log|env)$|\/\./i;
app.use(function (req, res, next) {
  let p = req.path;
  try { p = decodeURIComponent(p); } catch (_) { return res.status(400).end(); }
  if (PRIVATE_STATIC_RE.test(p.replace(/\\/g, '/').replace(/\/{2,}/g, '/'))) return plainNotFound(res);
  next();
});
app.use(serveVersionedHtml);
app.use(express.static(__dirname));
app.use(function (req, res) { return plainNotFound(res); });

const server = http.createServer(app);

const wss = new WebSocketServer({ server });

wss.on('connection', function (ws, req) {
  const url = new URL(req.url, 'http://localhost');
  const token = url.searchParams.get('token');
  const conversationId = parseInt(url.searchParams.get('conversation'), 10);

  if (!token || !conversationId) { ws.close(4001, 'Missing params'); return; }

  let viewer = null;
  let userId = null;
  try {
    const decoded = verifySiteToken(token);
    userId = decoded.sub;
    const dealerRow = db.prepare("SELECT d.id FROM dealerships d WHERE d.user_id = ? AND d.status = 'approved'").get(userId);
    if (dealerRow) {
      viewer = { role: 'dealer', userId: userId, dealershipId: dealerRow.id };
    } else {
      viewer = { role: 'buyer', userId: userId, dealershipId: null };
    }
  } catch (e) { ws.close(4001, 'Invalid token'); return; }

  const conversation = conversationsLib.getConversationById(conversationId);
  if (!conversation || !conversationsLib.isParticipant(conversation, viewer)) {
    ws.close(4003, 'Forbidden'); return;
  }

  const client = { ws, userId, role: viewer.role, dealershipId: viewer.dealershipId };
  wsRegister(conversationId, client);

  ws.on('close', function () { wsUnregister(conversationId, client); });
  ws.on('error', function () { wsUnregister(conversationId, client); });
});

server.listen(PORT, function () {
  console.log('CarFox server: http://localhost:' + PORT);
  console.log('Open the site at that address so sign-in uses the same saved database.');
});
