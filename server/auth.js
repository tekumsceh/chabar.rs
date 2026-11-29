import { createClient } from "@supabase/supabase-js";
import * as jose from "jose";
import { isBandLead } from "../shared/roles.js";
import { query, withTransaction } from "./db.js";
import { logger } from "./logger.js";

const BAND_COLORS = [
  "#276ef1",
  "#0b875b",
  "#b45309",
  "#7c3aed",
  "#be123c",
  "#0e7490",
  "#c2410c",
  "#4338ca",
  "#15803d",
  "#a21caf",
];

const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
const supabaseAnonKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
const jwtSecret = process.env.SUPABASE_JWT_SECRET || "";

export function pickBandColor(seed = "", usedColors = []) {
  const used = new Set(
    (usedColors || []).map((color) => String(color || "").toLowerCase()).filter(Boolean),
  );
  const available = BAND_COLORS.filter((color) => !used.has(color.toLowerCase()));
  const pool = available.length ? available : BAND_COLORS;
  const text = String(seed || Date.now());
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) {
    hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
  }
  return pool[hash % pool.length];
}

function uniquifyBandColors(bands) {
  const used = new Set();
  return bands.map((band) => {
    let color = String(band.color || "").toLowerCase();
    if (!color || used.has(color)) {
      color = pickBandColor(band.id || band.name, [...used]).toLowerCase();
    }
    used.add(color);
    return { ...band, color: BAND_COLORS.find((item) => item.toLowerCase() === color) || color };
  });
}

if (!supabaseUrl || !supabaseAnonKey) {
  logger.warn("SUPABASE_URL / SUPABASE_ANON_KEY missing — auth middleware will reject requests.");
}

const supabase = supabaseUrl && supabaseAnonKey ? createClient(supabaseUrl, supabaseAnonKey) : null;

const AUTH_CACHE_TTL_MS = 5 * 60_000;
const MEMBERSHIP_CACHE_TTL_MS = 60_000;
const AUTH_CACHE_MAX = 500;
const MEMBERSHIP_CACHE_MAX = 2_000;
const PROFILE_CACHE_MAX = 2_000;
// These maps live in this process. PM2 is expected to run a single instance.
const authUserCache = new Map();
const membershipCache = new Map();

export function clearMembershipCache() {
  membershipCache.clear();
}

/** Map insertion order = LRU-ish eviction of oldest keys when over cap. */
function setCapped(map, key, value, max) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest == null) break;
    map.delete(oldest);
  }
}

let jwks = null;
let hsSecret = null;

function getJwks() {
  if (!jwks && supabaseUrl) {
    jwks = jose.createRemoteJWKSet(new URL(`${supabaseUrl}/auth/v1/.well-known/jwks.json`));
  }
  return jwks;
}

function getHsSecret() {
  if (!hsSecret && jwtSecret) {
    hsSecret = new TextEncoder().encode(jwtSecret);
  }
  return hsSecret;
}

function userFromClaims(payload) {
  return {
    id: payload.sub,
    email: payload.email || "",
    email_confirmed_at: payload.email_confirmed_at || "",
    amr: payload.amr || [],
    user_metadata: payload.user_metadata || {},
    app_metadata: payload.app_metadata || {},
    role: payload.role,
  };
}

export function assertOwnerEmailConfigured() {
  if (process.env.NODE_ENV === "production" && !ownerEmailConfigured()) {
    throw new Error("OWNER_EMAIL is required in production");
  }
}

function ownerEmailConfigured() {
  return String(process.env.OWNER_EMAIL || "").trim().toLowerCase();
}

function emailIsVerified(user) {
  if (String(user?.email_confirmed_at || "").trim()) return true;
  const provider = String(user?.app_metadata?.provider || "").toLowerCase();
  if (provider === "google") return true;
  const providers = user?.app_metadata?.providers;
  if (Array.isArray(providers) && providers.some((item) => String(item).toLowerCase() === "google")) {
    return true;
  }
  const amr = user?.amr;
  if (!Array.isArray(amr)) return false;
  return amr.some((entry) => {
    const method = String(entry?.method || entry || "").toLowerCase();
    return method === "oauth" || method === "google";
  });
}

/** Verify JWT locally when possible — avoids a round-trip to Supabase Auth on every API call. */
async function verifyTokenLocally(token) {
  const header = jose.decodeProtectedHeader(token);

  if (header.alg?.startsWith("HS") && getHsSecret()) {
    const { payload } = await jose.jwtVerify(token, getHsSecret(), {
      algorithms: ["HS256", "HS384", "HS512"],
    });
    if (!payload?.sub) throw new Error("Invalid token claims");
    return userFromClaims(payload);
  }

  // Asymmetric keys (newer Supabase projects) via JWKS — one cached fetch, then local verify.
  try {
    const { payload } = await jose.jwtVerify(token, getJwks(), {
      algorithms: ["ES256", "RS256", "EdDSA"],
    });
    if (!payload?.sub) throw new Error("Invalid token claims");
    return userFromClaims(payload);
  } catch (jwksError) {
    if (getHsSecret()) {
      const { payload } = await jose.jwtVerify(token, getHsSecret(), {
        algorithms: ["HS256", "HS384", "HS512"],
      });
      if (!payload?.sub) throw new Error("Invalid token claims");
      return userFromClaims(payload);
    }
    throw jwksError;
  }
}

async function resolveUser(token) {
  const cached = authUserCache.get(token);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.user;
  }

  let user = null;

  try {
    user = await verifyTokenLocally(token);
  } catch {
    // Fall back to Auth API if local verify isn't configured / JWKS unavailable.
    if (!supabase) {
      const err = new Error("Auth not configured");
      err.status = 500;
      throw err;
    }
    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data?.user) {
      authUserCache.delete(token);
      const err = new Error(error?.message || "Invalid token");
      err.status = 401;
      throw err;
    }
    user = data.user;
  }

  let expiresAt = Date.now() + AUTH_CACHE_TTL_MS;
  try {
    const payload = jose.decodeJwt(token);
    if (payload.exp) {
      expiresAt = Math.min(expiresAt, payload.exp * 1000 - 5_000);
    }
  } catch {
    // keep default TTL
  }

  setCapped(authUserCache, token, { user, expiresAt }, AUTH_CACHE_MAX);
  return user;
}

export async function requireAuth(req, res, next) {
  try {
    if (!supabaseUrl || (!supabase && !jwtSecret)) {
      return res.status(500).json({ error: "Auth not configured", detail: "Missing Supabase env keys" });
    }

    const header = req.headers.authorization || "";
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    if (!token) {
      return res.status(401).json({ error: "Unauthorized", detail: "Missing access token" });
    }

    try {
      req.user = await resolveUser(token);
    } catch (authError) {
      return res.status(401).json({ error: "Unauthorized", detail: authError.message });
    }

    req.accessToken = token;

    try {
      await ensureProfileAndPersonalBand(req.user);
    } catch (setupError) {
      logger.error("Profile/band setup failed", {
        userId: req.user?.id,
        email: req.user?.email,
        message: setupError.message,
      });
      return res.status(500).json({
        error: "Setup failed",
        detail: "Nalog nije mogao da se dovrši. Pokušaj ponovo ili kontaktiraj podršku.",
      });
    }

    next();
  } catch (error) {
    next(error);
  }
}

const PROFILE_ENSURE_TTL_MS = 10 * 60_000;
const profileEnsuredAt = new Map();

export async function ensureProfileAndPersonalBand(user) {
  if (!user?.id) return;

  const cachedAt = profileEnsuredAt.get(user.id);
  if (cachedAt && Date.now() - cachedAt < PROFILE_ENSURE_TTL_MS) {
    return;
  }

  const email = (user.email || "").toLowerCase();
  const meta = user.user_metadata || {};
  const displayName =
    meta.display_name || meta.full_name || meta.name || email.split("@")[0] || "User";
  const ownerEmail = ownerEmailConfigured();
  const grantSuperadmin = Boolean(ownerEmail) && email === ownerEmail && emailIsVerified(user);
  const role = grantSuperadmin ? "superadmin" : "member";

  await withTransaction(async (tx) => {
    await tx(
      `INSERT INTO profiles (id, email, display_name, role)
       VALUES (:id, :email, :displayName, :role)
       ON CONFLICT (id) DO UPDATE
         SET email = EXCLUDED.email,
             display_name = COALESCE(NULLIF(EXCLUDED.display_name, ''), profiles.display_name),
             role = CASE
               WHEN :grantSuperadmin THEN 'superadmin'
               WHEN profiles.role = 'user' THEN 'member'
               ELSE profiles.role
             END,
             updated_at = NOW()`,
      { id: user.id, email, displayName, role, grantSuperadmin },
    );

    await tx(`SELECT pg_advisory_xact_lock(hashtext(:lockKey)::bigint)`, { lockKey: user.id });

    const existing = await tx(
      `SELECT b.id
       FROM bands b
       JOIN band_members bm ON bm.band_id = b.id
       WHERE bm.user_id = :userId AND b.kind = 'personal'
       LIMIT 1`,
      { userId: user.id },
    );

    if (!existing.rows[0]) {
      const used = await tx(`SELECT DISTINCT lower(color) AS color FROM bands WHERE color IS NOT NULL`);
      const color = pickBandColor(
        `${user.id}:personal`,
        used.rows.map((row) => row.color),
      );
      const created = await tx(
        `INSERT INTO bands (name, kind, color, created_by)
         VALUES ('Personal', 'personal', :color, :userId)
         RETURNING id`,
        { userId: user.id, color },
      );
      const bandId = created.rows[0].id;
      await tx(
        `INSERT INTO band_members (band_id, user_id, member_role)
         VALUES (:bandId, :userId, 'owner')`,
        { bandId, userId: user.id },
      );
      await tx(
        `INSERT INTO settings (band_id, setting_key, setting_value)
         VALUES
           (:bandId, 'exchangeRate', '116.5'),
           (:bandId, 'asOfDate', to_char(NOW(), 'DD.MM.YYYY.'))
         ON CONFLICT DO NOTHING`,
        { bandId },
      );
      membershipCache.clear();
    }
  });

  setCapped(profileEnsuredAt, user.id, Date.now(), PROFILE_CACHE_MAX);
}

/** Create profiles + Personal bands for auth.users that never finished app setup. */
export async function syncMissingProfilesFromAuth() {
  const ownerEmail = ownerEmailConfigured();
  const missing = await query(
    `SELECT u.id, u.email,
            COALESCE(
              NULLIF(u.raw_user_meta_data->>'full_name', ''),
              NULLIF(u.raw_user_meta_data->>'name', ''),
              NULLIF(u.raw_user_meta_data->>'display_name', ''),
              split_part(COALESCE(u.email, ''), '@', 1),
              'User'
            ) AS display_name
     FROM auth.users u
     LEFT JOIN profiles p ON p.id = u.id
     WHERE p.id IS NULL`,
  );

  const created = [];
  for (const row of missing.rows) {
    profileEnsuredAt.delete(row.id);
    await ensureProfileAndPersonalBand({
      id: row.id,
      email: row.email || "",
      user_metadata: { full_name: row.display_name },
    });
    created.push({ id: row.id, email: row.email, displayName: row.display_name });
  }

  return { ownerEmail, created };
}

export async function getMemberships(userId) {
  const result = await query(
    `SELECT b.id, b.name, b.kind, b.color, b.country_code, bm.member_role
     FROM band_members bm
     JOIN bands b ON b.id = bm.band_id
     WHERE bm.user_id = :userId
     ORDER BY CASE WHEN b.kind = 'personal' THEN 0 ELSE 1 END, b.name`,
    { userId },
  );
  return uniquifyBandColors(
    result.rows.map((row) => ({
      id: row.id,
      name: row.name,
      kind: row.kind,
      color: row.color || pickBandColor(row.id),
      countryCode: row.country_code || "",
      memberRole: row.member_role,
    })),
  );
}

export async function requireBandMember(req, res, next) {
  try {
    const bandId = req.headers["x-band-id"] || req.query.bandId || req.body?.bandId;
    if (!bandId) {
      return res.status(400).json({ error: "Missing band", detail: "X-Band-Id header required" });
    }
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(bandId))) {
      return res.status(400).json({ error: "Invalid band", detail: "Bend nije ispravan." });
    }

    const cacheKey = `${req.user.id}:${bandId}`;
    const cached = membershipCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      req.bandId = bandId;
      req.memberRole = cached.memberRole;
      return next();
    }

    const result = await query(
      `SELECT member_role
       FROM band_members
       WHERE band_id = :bandId AND user_id = :userId
       LIMIT 1`,
      { bandId, userId: req.user.id },
    );

    if (!result.rows[0]) {
      membershipCache.delete(cacheKey);
      return res.status(403).json({ error: "Forbidden", detail: "Not a member of this band" });
    }

    const memberRole = result.rows[0].member_role;
    setCapped(
      membershipCache,
      cacheKey,
      { memberRole, expiresAt: Date.now() + MEMBERSHIP_CACHE_TTL_MS },
      MEMBERSHIP_CACHE_MAX,
    );
    req.bandId = bandId;
    req.memberRole = memberRole;
    next();
  } catch (error) {
    next(error);
  }
}

/** Owner or lead of the active band (must run after requireBandMember). */
export function requireBandAdmin(req, res, next) {
  if (isBandLead(req.memberRole)) {
    return next();
  }
  return res.status(403).json({ error: "Forbidden", detail: "Band lead role required" });
}
