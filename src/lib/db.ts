import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Pool } from "pg";
import { calculateItemizedBudget } from "@/lib/budget-calculator";
import type {
  AuthUser,
  ChatHistoryEntry,
  ChatMessage,
  SupportedLanguage,
  TripPlan,
} from "@/types/travel";

const DATA_DIR = path.join(process.cwd(), "data");
const DB_PATH = path.join(DATA_DIR, "tripgenie.db");
const JSON_FALLBACK_PATH = path.join(DATA_DIR, "tripgenie-store.json");

interface SqliteStatementLike {
  run: (...args: unknown[]) => { changes?: number };
  get: (...args: unknown[]) => unknown;
  all: (...args: unknown[]) => unknown[];
}

interface SqliteDbLike {
  exec: (sql: string) => void;
  prepare: (sql: string) => SqliteStatementLike;
}

export interface UserRecord {
  id: string;
  name: string;
  email: string;
  passwordHash: string;
  createdAt: string;
}

interface ScopedTripRecord extends TripPlan {
  userId: string;
}

interface ScopedSessionRecord {
  id: string;
  userId: string;
  title: string;
  language: string;
  activeTripId: string | null;
  activeTripJson?: string | null;
  previousInteractionId?: string;
  updatedAt: string;
}

interface JsonStoreData {
  users: UserRecord[];
  trips: ScopedTripRecord[];
  sessions: Record<string, ScopedSessionRecord>;
  messages: Record<string, (ChatMessage & { userId?: string })[]>;
}

let pgPool: Pool | null = null;
let pgInitPromise: Promise<Pool> | null = null;

let dbInstance: SqliteDbLike | null = null;
let sqliteChecked = false;
let sqliteAvailable = false;

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

export function scopeSessionKey(userId: string, sessionId: string): string {
  const prefix = `${userId}:`;
  return sessionId.startsWith(prefix) ? sessionId : `${prefix}${sessionId}`;
}

export function getStorageMode(): "postgres" | "sqlite" | "json" {
  if (process.env.DATABASE_URL?.trim()) return "postgres";
  return getSqliteDb() ? "sqlite" : "json";
}

async function getPostgresPool(): Promise<Pool | null> {
  const connStr = process.env.DATABASE_URL?.trim();
  if (!connStr) return null;

  if (!pgInitPromise) {
    pgInitPromise = (async () => {
      const useSsl =
        !connStr.includes("localhost") &&
        !connStr.includes("127.0.0.1") &&
        !connStr.includes("sslmode=disable");

      const pool = new Pool({
        connectionString: connStr,
        ssl: useSsl ? { rejectUnauthorized: false } : false,
        max: 10,
      });

      await pool.query(`
        CREATE TABLE IF NOT EXISTS users (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          email TEXT NOT NULL UNIQUE,
          password_hash TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS trips (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          title TEXT NOT NULL,
          destination TEXT NOT NULL,
          country TEXT NOT NULL,
          lat DOUBLE PRECISION NOT NULL,
          lng DOUBLE PRECISION NOT NULL,
          days_count INTEGER NOT NULL,
          budget_tier TEXT NOT NULL,
          total_budget DOUBLE PRECISION NOT NULL,
          currency TEXT NOT NULL,
          language TEXT NOT NULL,
          is_favorite INTEGER NOT NULL DEFAULT 1,
          trip_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS chat_sessions (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          title TEXT NOT NULL,
          language TEXT NOT NULL,
          active_trip_id TEXT,
          active_trip_json TEXT,
          previous_interaction_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS chat_messages (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          role TEXT NOT NULL,
          content TEXT NOT NULL,
          meta_json TEXT,
          created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_trips_user ON trips (user_id, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_sessions_user ON chat_sessions (user_id, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_messages_session ON chat_messages (session_id, user_id, created_at ASC);
      `);

      pgPool = pool;
      return pool;
    })().catch((err) => {
      pgInitPromise = null;
      throw err;
    });
  }

  return pgPool ?? pgInitPromise;
}

function getSqliteDb(): SqliteDbLike | null {
  if (dbInstance) return dbInstance;
  if (sqliteChecked && !sqliteAvailable) return null;

  sqliteChecked = true;
  try {
    ensureDataDir();
    const dynamicRequire = eval("require") as (id: string) => {
      DatabaseSync?: new (p: string) => SqliteDbLike;
    };
    const sqliteMod = dynamicRequire("node:sqlite");
    if (!sqliteMod?.DatabaseSync) {
      sqliteAvailable = false;
      return null;
    }

    const db = new sqliteMod.DatabaseSync(DB_PATH);
    db.exec(`
      PRAGMA journal_mode = WAL;

      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS trips (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL,
        destination TEXT NOT NULL,
        country TEXT NOT NULL,
        lat REAL NOT NULL,
        lng REAL NOT NULL,
        days_count INTEGER NOT NULL,
        budget_tier TEXT NOT NULL,
        total_budget REAL NOT NULL,
        currency TEXT NOT NULL,
        language TEXT NOT NULL,
        is_favorite INTEGER NOT NULL DEFAULT 1,
        trip_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chat_sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL,
        language TEXT NOT NULL,
        active_trip_id TEXT,
        active_trip_json TEXT,
        previous_interaction_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chat_messages (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL DEFAULT '',
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        meta_json TEXT,
        created_at TEXT NOT NULL
      );
    `);

    const migrations = [
      `ALTER TABLE trips ADD COLUMN user_id TEXT NOT NULL DEFAULT '';`,
      `ALTER TABLE chat_sessions ADD COLUMN user_id TEXT NOT NULL DEFAULT '';`,
      `ALTER TABLE chat_sessions ADD COLUMN active_trip_json TEXT;`,
      `ALTER TABLE chat_messages ADD COLUMN user_id TEXT NOT NULL DEFAULT '';`,
    ];
    for (const sql of migrations) {
      try {
        db.exec(sql);
      } catch {
        // Column already exists
      }
    }

    sqliteAvailable = true;
    dbInstance = db;
    return db;
  } catch {
    sqliteAvailable = false;
    return null;
  }
}

function readJsonStore(): JsonStoreData {
  ensureDataDir();
  if (!fs.existsSync(JSON_FALLBACK_PATH)) {
    const initial: JsonStoreData = {
      users: [],
      trips: [],
      sessions: {},
      messages: {},
    };
    fs.writeFileSync(JSON_FALLBACK_PATH, JSON.stringify(initial, null, 2), "utf8");
    return initial;
  }
  const parsed = JSON.parse(fs.readFileSync(JSON_FALLBACK_PATH, "utf8")) as Partial<JsonStoreData>;
  return {
    users: Array.isArray(parsed.users) ? parsed.users : [],
    trips: Array.isArray(parsed.trips) ? parsed.trips : [],
    sessions: parsed.sessions ?? {},
    messages: parsed.messages ?? {},
  };
}

function writeJsonStore(data: JsonStoreData) {
  ensureDataDir();
  fs.writeFileSync(JSON_FALLBACK_PATH, JSON.stringify(data, null, 2), "utf8");
}

/* ------------------------------------------------------------------ */
/* User Accounts                                                      */
/* ------------------------------------------------------------------ */

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export async function findUserByEmail(email: string): Promise<UserRecord | null> {
  const norm = normalizeEmail(email);
  const pg = await getPostgresPool();
  if (pg) {
    const res = await pg.query(
      "SELECT id, name, email, password_hash, created_at FROM users WHERE LOWER(email) = $1 LIMIT 1",
      [norm]
    );
    const row = res.rows[0] as
      | { id: string; name: string; email: string; password_hash: string; created_at: string }
      | undefined;
    if (!row) return null;
    return {
      id: row.id,
      name: row.name,
      email: row.email,
      passwordHash: row.password_hash,
      createdAt: row.created_at,
    };
  }

  const db = getSqliteDb();
  if (!db) {
    return readJsonStore().users.find((u) => normalizeEmail(u.email) === norm) ?? null;
  }
  const row = db
    .prepare("SELECT id, name, email, password_hash, created_at FROM users WHERE LOWER(email) = ?")
    .get(norm) as
    | { id: string; name: string; email: string; password_hash: string; created_at: string }
    | undefined;
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    passwordHash: row.password_hash,
    createdAt: row.created_at,
  };
}

export async function getUserById(id: string): Promise<AuthUser | null> {
  const pg = await getPostgresPool();
  if (pg) {
    const res = await pg.query(
      "SELECT id, name, email, created_at FROM users WHERE id = $1 LIMIT 1",
      [id]
    );
    const row = res.rows[0] as
      | { id: string; name: string; email: string; created_at: string }
      | undefined;
    if (!row) return null;
    return { id: row.id, name: row.name, email: row.email, createdAt: row.created_at };
  }

  const db = getSqliteDb();
  if (!db) {
    const found = readJsonStore().users.find((u) => u.id === id);
    if (!found) return null;
    return { id: found.id, name: found.name, email: found.email, createdAt: found.createdAt };
  }
  const row = db
    .prepare("SELECT id, name, email, created_at FROM users WHERE id = ?")
    .get(id) as { id: string; name: string; email: string; created_at: string } | undefined;
  if (!row) return null;
  return { id: row.id, name: row.name, email: row.email, createdAt: row.created_at };
}

export async function createUser(input: {
  name: string;
  email: string;
  passwordHash: string;
}): Promise<AuthUser> {
  const normEmail = normalizeEmail(input.email);
  const cleanName = input.name.trim();
  const now = new Date().toISOString();
  const id = `u-${crypto.randomUUID()}`;

  if (await findUserByEmail(normEmail)) {
    throw new Error("EMAIL_EXISTS");
  }

  const pg = await getPostgresPool();
  if (pg) {
    await pg.query(
      "INSERT INTO users (id, name, email, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)",
      [id, cleanName, normEmail, input.passwordHash, now]
    );
    return { id, name: cleanName, email: normEmail, createdAt: now };
  }

  const db = getSqliteDb();
  if (!db) {
    const store = readJsonStore();
    store.users.push({
      id,
      name: cleanName,
      email: normEmail,
      passwordHash: input.passwordHash,
      createdAt: now,
    });
    writeJsonStore(store);
    return { id, name: cleanName, email: normEmail, createdAt: now };
  }

  db.prepare(
    "INSERT INTO users (id, name, email, password_hash, created_at) VALUES (?, ?, ?, ?, ?)"
  ).run(id, cleanName, normEmail, input.passwordHash, now);

  return { id, name: cleanName, email: normEmail, createdAt: now };
}

/* ------------------------------------------------------------------ */
/* Per-User Saved Trips                                               */
/* ------------------------------------------------------------------ */

function hydrateTripRow(r: { trip_json: string; is_favorite: number; updated_at: string }): TripPlan {
  const parsed = JSON.parse(r.trip_json) as TripPlan;
  parsed.isFavorite = Boolean(r.is_favorite);
  parsed.updatedAt = r.updated_at;
  if (!parsed.budget?.lineItems || parsed.budget.lineItems.length === 0) {
    parsed.budget = calculateItemizedBudget(parsed, parsed.budget?.tips);
  }
  return parsed;
}

export async function listSavedTrips(userId: string): Promise<TripPlan[]> {
  const pg = await getPostgresPool();
  if (pg) {
    const res = await pg.query(
      "SELECT trip_json, is_favorite, updated_at FROM trips WHERE user_id = $1 ORDER BY updated_at DESC",
      [userId]
    );
    return (res.rows as { trip_json: string; is_favorite: number; updated_at: string }[]).map(
      hydrateTripRow
    );
  }

  const db = getSqliteDb();
  if (!db) {
    return readJsonStore().trips
      .filter((t) => t.userId === userId)
      .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
  }
  const rows = db
    .prepare(
      "SELECT trip_json, is_favorite, updated_at FROM trips WHERE user_id = ? ORDER BY updated_at DESC"
    )
    .all(userId) as { trip_json: string; is_favorite: number; updated_at: string }[];
  return rows.map(hydrateTripRow);
}

export async function getSavedTrip(id: string, userId: string): Promise<TripPlan | null> {
  const pg = await getPostgresPool();
  if (pg) {
    const res = await pg.query(
      "SELECT trip_json, is_favorite, updated_at FROM trips WHERE id = $1 AND user_id = $2 LIMIT 1",
      [id, userId]
    );
    const row = res.rows[0] as
      | { trip_json: string; is_favorite: number; updated_at: string }
      | undefined;
    return row ? hydrateTripRow(row) : null;
  }

  const db = getSqliteDb();
  if (!db) {
    return readJsonStore().trips.find((t) => t.id === id && t.userId === userId) ?? null;
  }
  const row = db
    .prepare("SELECT trip_json, is_favorite, updated_at FROM trips WHERE id = ? AND user_id = ?")
    .get(id, userId) as { trip_json: string; is_favorite: number; updated_at: string } | undefined;
  return row ? hydrateTripRow(row) : null;
}

export async function upsertTrip(trip: TripPlan, userId: string): Promise<TripPlan> {
  const now = new Date().toISOString();
  let safeId = trip.id;

  const pg = await getPostgresPool();
  if (pg) {
    const existing = await pg.query("SELECT user_id FROM trips WHERE id = $1 LIMIT 1", [safeId]);
    if (existing.rows[0] && existing.rows[0].user_id !== userId) {
      safeId = `${trip.id}-${crypto.randomUUID().slice(0, 6)}`;
    }
    const updated: TripPlan = {
      ...trip,
      id: safeId,
      createdAt: trip.createdAt ?? now,
      updatedAt: now,
    };
    await pg.query(
      `INSERT INTO trips (id, user_id, title, destination, country, lat, lng, days_count, budget_tier, total_budget, currency, language, is_favorite, trip_json, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
       ON CONFLICT(id) DO UPDATE SET
         title = excluded.title,
         destination = excluded.destination,
         country = excluded.country,
         lat = excluded.lat,
         lng = excluded.lng,
         days_count = excluded.days_count,
         budget_tier = excluded.budget_tier,
         total_budget = excluded.total_budget,
         currency = excluded.currency,
         language = excluded.language,
         is_favorite = excluded.is_favorite,
         trip_json = excluded.trip_json,
         updated_at = excluded.updated_at
       WHERE trips.user_id = excluded.user_id`,
      [
        updated.id,
        userId,
        updated.title,
        updated.destination,
        updated.country,
        updated.lat,
        updated.lng,
        updated.daysCount,
        updated.budgetTier,
        updated.budget.totalUsd,
        updated.currency,
        updated.language,
        updated.isFavorite ? 1 : 0,
        JSON.stringify(updated),
        updated.createdAt!,
        updated.updatedAt!,
      ]
    );
    return updated;
  }

  const db = getSqliteDb();
  if (!db) {
    const store = readJsonStore();
    const conflict = store.trips.find((t) => t.id === safeId && t.userId !== userId);
    if (conflict) {
      safeId = `${trip.id}-${crypto.randomUUID().slice(0, 6)}`;
    }
    const updated: ScopedTripRecord = {
      ...trip,
      id: safeId,
      userId,
      createdAt: trip.createdAt ?? now,
      updatedAt: now,
    };
    store.trips = [
      updated,
      ...store.trips.filter((t) => !(t.id === updated.id && t.userId === userId)),
    ];
    writeJsonStore(store);
    return updated;
  }

  const existingOwner = db
    .prepare("SELECT user_id FROM trips WHERE id = ?")
    .get(safeId) as { user_id?: string } | undefined;
  if (existingOwner && existingOwner.user_id !== userId) {
    safeId = `${trip.id}-${crypto.randomUUID().slice(0, 6)}`;
  }

  const updated: TripPlan = {
    ...trip,
    id: safeId,
    createdAt: trip.createdAt ?? now,
    updatedAt: now,
  };

  db.prepare(`
    INSERT INTO trips (id, user_id, title, destination, country, lat, lng, days_count, budget_tier, total_budget, currency, language, is_favorite, trip_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      title = excluded.title,
      destination = excluded.destination,
      country = excluded.country,
      lat = excluded.lat,
      lng = excluded.lng,
      days_count = excluded.days_count,
      budget_tier = excluded.budget_tier,
      total_budget = excluded.total_budget,
      currency = excluded.currency,
      language = excluded.language,
      is_favorite = excluded.is_favorite,
      trip_json = excluded.trip_json,
      updated_at = excluded.updated_at
    WHERE trips.user_id = excluded.user_id
  `).run(
    updated.id,
    userId,
    updated.title,
    updated.destination,
    updated.country,
    updated.lat,
    updated.lng,
    updated.daysCount,
    updated.budgetTier,
    updated.budget.totalUsd,
    updated.currency,
    updated.language,
    updated.isFavorite ? 1 : 0,
    JSON.stringify(updated),
    updated.createdAt!,
    updated.updatedAt!
  );
  return updated;
}

export async function deleteSavedTrip(id: string, userId: string): Promise<boolean> {
  const pg = await getPostgresPool();
  if (pg) {
    const res = await pg.query("DELETE FROM trips WHERE id = $1 AND user_id = $2", [id, userId]);
    return (res.rowCount ?? 0) > 0;
  }

  const db = getSqliteDb();
  if (!db) {
    const store = readJsonStore();
    const prevLen = store.trips.length;
    store.trips = store.trips.filter((t) => !(t.id === id && t.userId === userId));
    writeJsonStore(store);
    return store.trips.length < prevLen;
  }
  const res = db.prepare("DELETE FROM trips WHERE id = ? AND user_id = ?").run(id, userId);
  return Number(res.changes ?? 0) > 0;
}

/* ------------------------------------------------------------------ */
/* Per-User Chat Sessions & History                                   */
/* ------------------------------------------------------------------ */

export async function ensureChatSession(
  userId: string,
  sessionId: string,
  language: string,
  title = "Trip Planning Session"
) {
  const key = scopeSessionKey(userId, sessionId);
  const now = new Date().toISOString();

  const pg = await getPostgresPool();
  if (pg) {
    await pg.query(
      `INSERT INTO chat_sessions (id, user_id, title, language, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT(id) DO UPDATE SET
         updated_at = excluded.updated_at,
         language = excluded.language,
         title = CASE WHEN chat_sessions.title = 'TripGenie AI Chat' OR chat_sessions.title = 'Trip Planning Session' THEN excluded.title ELSE chat_sessions.title END
       WHERE chat_sessions.user_id = excluded.user_id`,
      [key, userId, title, language, now, now]
    );
    return;
  }

  const db = getSqliteDb();
  if (!db) {
    const store = readJsonStore();
    const existing = store.sessions[key];
    store.sessions[key] = {
      id: key,
      userId,
      title:
        existing?.title && existing.title !== "TripGenie AI Chat" && existing.title !== "Trip Planning Session"
          ? existing.title
          : title,
      language,
      activeTripId: existing?.activeTripId ?? null,
      activeTripJson: existing?.activeTripJson ?? null,
      previousInteractionId: existing?.previousInteractionId,
      updatedAt: now,
    };
    writeJsonStore(store);
    return;
  }

  db.prepare(`
    INSERT INTO chat_sessions (id, user_id, title, language, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      updated_at = excluded.updated_at,
      language = excluded.language,
      title = CASE WHEN chat_sessions.title = 'TripGenie AI Chat' OR chat_sessions.title = 'Trip Planning Session' THEN excluded.title ELSE chat_sessions.title END
    WHERE chat_sessions.user_id = excluded.user_id
  `).run(key, userId, title, language, now, now);
}

export async function updateSessionContext(
  userId: string,
  sessionId: string,
  activeTripId: string | null,
  previousInteractionId?: string,
  tripSnapshot?: TripPlan | null,
  sessionTitle?: string
) {
  const key = scopeSessionKey(userId, sessionId);
  const now = new Date().toISOString();
  const snapshotStr = tripSnapshot ? JSON.stringify(tripSnapshot) : null;

  const pg = await getPostgresPool();
  if (pg) {
    await pg.query(
      `UPDATE chat_sessions
       SET title = COALESCE($1, title),
           active_trip_id = COALESCE($2, active_trip_id),
           active_trip_json = COALESCE($3, active_trip_json),
           previous_interaction_id = COALESCE($4, previous_interaction_id),
           updated_at = $5
       WHERE id = $6 AND user_id = $7`,
      [
        sessionTitle ?? null,
        activeTripId,
        snapshotStr,
        previousInteractionId ?? null,
        now,
        key,
        userId,
      ]
    );
    return;
  }

  const db = getSqliteDb();
  if (!db) {
    const store = readJsonStore();
    const existing = store.sessions[key];
    if (existing && existing.userId === userId) {
      if (sessionTitle) existing.title = sessionTitle;
      existing.activeTripId = activeTripId ?? existing.activeTripId;
      if (snapshotStr) existing.activeTripJson = snapshotStr;
      if (previousInteractionId) existing.previousInteractionId = previousInteractionId;
      existing.updatedAt = now;
      writeJsonStore(store);
    }
    return;
  }

  db.prepare(`
    UPDATE chat_sessions
    SET title = COALESCE(?, title),
        active_trip_id = COALESCE(?, active_trip_id),
        active_trip_json = COALESCE(?, active_trip_json),
        previous_interaction_id = COALESCE(?, previous_interaction_id),
        updated_at = ?
    WHERE id = ? AND user_id = ?
  `).run(
    sessionTitle ?? null,
    activeTripId,
    snapshotStr,
    previousInteractionId ?? null,
    now,
    key,
    userId
  );
}

export async function listChatHistory(userId: string): Promise<ChatHistoryEntry[]> {
  const pg = await getPostgresPool();
  if (pg) {
    const sessRes = await pg.query(
      "SELECT id, title, language, active_trip_json, updated_at FROM chat_sessions WHERE user_id = $1 ORDER BY updated_at DESC",
      [userId]
    );
    const sessions = sessRes.rows as {
      id: string;
      title: string;
      language: string;
      active_trip_json?: string | null;
      updated_at: string;
    }[];
    const entries: ChatHistoryEntry[] = [];
    for (const s of sessions) {
      const msgs = await listChatMessages(userId, s.id);
      if (msgs.length === 0) continue;
      const trip = s.active_trip_json ? (JSON.parse(s.active_trip_json) as TripPlan) : null;
      entries.push({
        sessionId: s.id,
        title: trip?.title || s.title,
        language: (s.language as SupportedLanguage) || "en",
        messageCount: msgs.length,
        lastMessage: msgs[msgs.length - 1]?.content ?? "",
        tripSnapshot: trip,
        messages: msgs,
        updatedAt: s.updated_at,
      });
    }
    return entries;
  }

  const db = getSqliteDb();
  if (!db) {
    const store = readJsonStore();
    return Object.values(store.sessions)
      .filter((s) => s.userId === userId)
      .map((s) => {
        const msgs = (store.messages[s.id] ?? []).filter(
          (m) => !m.userId || m.userId === userId
        );
        const trip = s.activeTripJson ? (JSON.parse(s.activeTripJson) as TripPlan) : null;
        return {
          sessionId: s.id,
          title: trip?.title || s.title,
          language: (s.language as SupportedLanguage) || "en",
          messageCount: msgs.length,
          lastMessage: msgs[msgs.length - 1]?.content ?? "",
          tripSnapshot: trip,
          messages: msgs,
          updatedAt: s.updatedAt,
        };
      })
      .filter((e) => e.messageCount > 0)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  const sessions = db
    .prepare(
      "SELECT id, title, language, active_trip_json, updated_at FROM chat_sessions WHERE user_id = ? ORDER BY updated_at DESC"
    )
    .all(userId) as {
      id: string;
      title: string;
      language: string;
      active_trip_json?: string | null;
      updated_at: string;
    }[];

  const entries: ChatHistoryEntry[] = [];
  for (const s of sessions) {
    const msgs = await listChatMessages(userId, s.id);
    if (msgs.length === 0) continue;
    const trip = s.active_trip_json ? (JSON.parse(s.active_trip_json) as TripPlan) : null;
    entries.push({
      sessionId: s.id,
      title: trip?.title || s.title,
      language: (s.language as SupportedLanguage) || "en",
      messageCount: msgs.length,
      lastMessage: msgs[msgs.length - 1]?.content ?? "",
      tripSnapshot: trip,
      messages: msgs,
      updatedAt: s.updated_at,
    });
  }
  return entries;
}

export async function getSessionInteractionId(
  userId: string,
  sessionId: string
): Promise<string | undefined> {
  const key = scopeSessionKey(userId, sessionId);
  const pg = await getPostgresPool();
  if (pg) {
    const res = await pg.query(
      "SELECT previous_interaction_id FROM chat_sessions WHERE id = $1 AND user_id = $2 LIMIT 1",
      [key, userId]
    );
    return (res.rows[0] as { previous_interaction_id?: string | null } | undefined)
      ?.previous_interaction_id ?? undefined;
  }

  const db = getSqliteDb();
  if (!db) {
    const s = readJsonStore().sessions[key];
    return s?.userId === userId ? s.previousInteractionId : undefined;
  }
  const row = db
    .prepare("SELECT previous_interaction_id FROM chat_sessions WHERE id = ? AND user_id = ?")
    .get(key, userId) as { previous_interaction_id?: string | null } | undefined;
  return row?.previous_interaction_id ?? undefined;
}

export async function saveChatMessage(userId: string, sessionId: string, msg: ChatMessage) {
  const key = scopeSessionKey(userId, sessionId);
  const metaStr = JSON.stringify({
    engine: msg.engine,
    tripUpdated: msg.tripUpdated,
    suggestions: msg.suggestions,
    adjustmentSummary: msg.adjustmentSummary,
  });

  const pg = await getPostgresPool();
  if (pg) {
    await pg.query(
      `INSERT INTO chat_messages (id, user_id, session_id, role, content, meta_json, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [`${userId}-${msg.id}`, userId, key, msg.role, msg.content, metaStr, msg.createdAt]
    );
    return;
  }

  const db = getSqliteDb();
  if (!db) {
    const store = readJsonStore();
    const list = store.messages[key] ?? [];
    list.push({ ...msg, userId });
    store.messages[key] = list;
    writeJsonStore(store);
    return;
  }

  db.prepare(`
    INSERT INTO chat_messages (id, user_id, session_id, role, content, meta_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(`${userId}-${msg.id}`, userId, key, msg.role, msg.content, metaStr, msg.createdAt);
}

export async function listChatMessages(userId: string, sessionId: string): Promise<ChatMessage[]> {
  const key = scopeSessionKey(userId, sessionId);
  const pg = await getPostgresPool();
  if (pg) {
    const res = await pg.query(
      "SELECT id, role, content, meta_json, created_at FROM chat_messages WHERE session_id = $1 AND user_id = $2 ORDER BY created_at ASC",
      [key, userId]
    );
    return (
      res.rows as {
        id: string;
        role: "user" | "assistant";
        content: string;
        meta_json?: string;
        created_at: string;
      }[]
    ).map((r) => {
      const meta = r.meta_json ? JSON.parse(r.meta_json) : {};
      return {
        id: r.id,
        role: r.role,
        content: r.content,
        createdAt: r.created_at,
        ...meta,
      };
    });
  }

  const db = getSqliteDb();
  if (!db) {
    const msgs = readJsonStore().messages[key] ?? [];
    return msgs.filter((m) => !m.userId || m.userId === userId);
  }

  const rows = db
    .prepare(
      "SELECT id, role, content, meta_json, created_at FROM chat_messages WHERE session_id = ? AND user_id = ? ORDER BY created_at ASC"
    )
    .all(key, userId) as {
      id: string;
      role: "user" | "assistant";
      content: string;
      meta_json?: string;
      created_at: string;
    }[];
  return rows.map((r) => {
    const meta = r.meta_json ? JSON.parse(r.meta_json) : {};
    return {
      id: r.id,
      role: r.role,
      content: r.content,
      createdAt: r.created_at,
      ...meta,
    };
  });
}

export async function clearChatSession(userId: string, sessionId: string) {
  const key = scopeSessionKey(userId, sessionId);
  const pg = await getPostgresPool();
  if (pg) {
    await pg.query("DELETE FROM chat_messages WHERE session_id = $1 AND user_id = $2", [
      key,
      userId,
    ]);
    await pg.query("DELETE FROM chat_sessions WHERE id = $1 AND user_id = $2", [key, userId]);
    return;
  }

  const db = getSqliteDb();
  if (!db) {
    const store = readJsonStore();
    if (store.sessions[key]?.userId === userId) {
      delete store.messages[key];
      delete store.sessions[key];
      writeJsonStore(store);
    }
    return;
  }

  db.prepare("DELETE FROM chat_messages WHERE session_id = ? AND user_id = ?").run(key, userId);
  db.prepare("DELETE FROM chat_sessions WHERE id = ? AND user_id = ?").run(key, userId);
}

export async function clearAllUserChatHistory(userId: string) {
  const pg = await getPostgresPool();
  if (pg) {
    await pg.query("DELETE FROM chat_messages WHERE user_id = $1", [userId]);
    await pg.query("DELETE FROM chat_sessions WHERE user_id = $1", [userId]);
    return;
  }

  const db = getSqliteDb();
  if (!db) {
    const store = readJsonStore();
    for (const [id, s] of Object.entries(store.sessions)) {
      if (s.userId === userId) {
        delete store.sessions[id];
        delete store.messages[id];
      }
    }
    writeJsonStore(store);
    return;
  }

  db.prepare("DELETE FROM chat_messages WHERE user_id = ?").run(userId);
  db.prepare("DELETE FROM chat_sessions WHERE user_id = ?").run(userId);
}
