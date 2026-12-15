import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const ALGO = 'aes-256-gcm';
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;

export const POSTGRES_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS discord_aiboom_tokens (
  discord_user_id TEXT PRIMARY KEY,
  token_ciphertext BYTEA,
  iv BYTEA,
  auth_tag BYTEA,
  last_op_seq BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE discord_aiboom_tokens
  ADD COLUMN IF NOT EXISTS last_op_seq BIGINT NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS discord_processed_interactions (
  interaction_id TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS discord_pending_quotes (
  pending_id TEXT PRIMARY KEY,
  discord_user_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);
`.trim();

/**
 * Derive a deterministic 32-byte AES-256 key from a configured secret string.
 * Throws if an explicitly passed secret is too short (< 16 chars).
 */
export function deriveEncryptionKey(secret) {
  if (Buffer.isBuffer(secret)) {
    if (secret.length !== 32) {
      throw new Error('Encryption key Buffer must be exactly 32 bytes.');
    }
    return Buffer.from(secret);
  }
  const str = String(secret ?? '').trim();
  if (str.length < 16) {
    throw new Error('TOKEN_ENCRYPTION_KEY must be at least 16 characters.');
  }
  return createHash('sha256').update(`aiboom-discord-token-v1:${str}`, 'utf8').digest();
}

function normalizeUserId(userId) {
  const id = String(userId ?? '').trim();
  if (!/^\d{15,22}$/.test(id)) {
    throw new Error('Invalid Discord user ID.');
  }
  return id;
}

function normalizeOpSeq(opSeq) {
  if (opSeq === undefined || opSeq === null) return null;
  if (typeof opSeq === 'bigint') return opSeq;
  if (typeof opSeq === 'number' && Number.isSafeInteger(opSeq) && opSeq >= 0) return BigInt(opSeq);
  const str = String(opSeq).trim();
  if (/^\d{1,22}$/.test(str)) return BigInt(str);
  throw new Error('Invalid opSeq (expected non-negative integer or Discord snowflake).');
}

export function encryptToken(plainToken, keyBuf, userId) {
  const uid = normalizeUserId(userId);
  const token = String(plainToken ?? '').trim();
  if (!token || /[\u0000-\u001f\u007f\s]/.test(token)) {
    throw new Error('Invalid MCP token format.');
  }
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGO, keyBuf, iv, { authTagLength: AUTH_TAG_BYTES });
  cipher.setAAD(Buffer.from(`discord_user:${uid}`, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return { ciphertext, iv, authTag };
}

export function decryptToken({ ciphertext, iv, authTag }, keyBuf, userId) {
  const uid = normalizeUserId(userId);
  const decipher = createDecipheriv(ALGO, keyBuf, iv, { authTagLength: AUTH_TAG_BYTES });
  decipher.setAAD(Buffer.from(`discord_user:${uid}`, 'utf8'));
  decipher.setAuthTag(authTag);
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return plain.toString('utf8');
}

/**
 * In-memory AES-256-GCM encrypted per-user token store with strict monotonic opSeq ordering.
 * Both stale connects AND stale disconnects (opSeq <= lastOpSeq) are rejected safely.
 */
export class EncryptedMemoryTokenStore {
  #key;
  #records = new Map();
  #autoSeq = 0n;

  constructor({ encryptionKey } = {}) {
    this.#key = encryptionKey ? deriveEncryptionKey(encryptionKey) : randomBytes(32);
  }

  #nextSeq(opSeq) {
    const parsed = normalizeOpSeq(opSeq);
    if (parsed !== null) return parsed;
    this.#autoSeq += 1n;
    return this.#autoSeq;
  }

  async set(userId, plainToken, { opSeq = null } = {}) {
    const uid = normalizeUserId(userId);
    const seq = this.#nextSeq(opSeq);
    const existing = this.#records.get(uid);
    if (existing && seq <= existing.lastOpSeq) {
      return false;
    }
    const sealed = encryptToken(plainToken, this.#key, uid);
    this.#records.set(uid, {
      ...sealed,
      lastOpSeq: seq,
      updatedAt: new Date().toISOString(),
    });
    return true;
  }

  async get(userId) {
    const uid = normalizeUserId(userId);
    const rec = this.#records.get(uid);
    if (!rec || !rec.ciphertext) return null;
    return decryptToken(rec, this.#key, uid);
  }

  async has(userId) {
    const uid = normalizeUserId(userId);
    const rec = this.#records.get(uid);
    return Boolean(rec && rec.ciphertext);
  }

  async getMeta(userId) {
    const uid = normalizeUserId(userId);
    const rec = this.#records.get(uid);
    if (!rec || !rec.ciphertext) return { connected: false, updatedAt: null };
    return { connected: true, updatedAt: rec.updatedAt };
  }

  async delete(userId, { opSeq = null } = {}) {
    const uid = normalizeUserId(userId);
    const seq = this.#nextSeq(opSeq);
    const existing = this.#records.get(uid);
    // Strict monotonic check: a stale disconnect (opSeq <= lastOpSeq) MUST NOT wipe a newer connect!
    if (existing && seq <= existing.lastOpSeq) {
      return { applied: false, hadToken: Boolean(existing.ciphertext) };
    }
    const hadToken = Boolean(existing && existing.ciphertext);
    this.#records.set(uid, {
      ciphertext: null,
      iv: null,
      authTag: null,
      lastOpSeq: seq,
      updatedAt: new Date().toISOString(),
    });
    return { applied: true, hadToken };
  }

  toJSON() {
    let active = 0;
    for (const r of this.#records.values()) if (r.ciphertext) active += 1;
    return { store: 'EncryptedMemoryTokenStore', count: active };
  }

  [Symbol.for('nodejs.util.inspect.custom')]() {
    let active = 0;
    for (const r of this.#records.values()) if (r.ciphertext) active += 1;
    return `[EncryptedMemoryTokenStore count=${active}]`;
  }
}

/**
 * PostgreSQL AES-256-GCM encrypted per-user token store with strict monotonic opSeq on BOTH set and delete.
 */
export class PostgresTokenStore {
  #key;
  #query;
  #autoSeq = 0n;

  constructor({ query, encryptionKey }) {
    if (typeof query !== 'function') {
      throw new Error('PostgresTokenStore requires a query(sql, params) function.');
    }
    this.#key = deriveEncryptionKey(encryptionKey);
    this.#query = query;
  }

  #nextSeq(opSeq) {
    const parsed = normalizeOpSeq(opSeq);
    if (parsed !== null) return parsed.toString();
    this.#autoSeq += 1n;
    return this.#autoSeq.toString();
  }

  async init() {
    await this.#query(POSTGRES_SCHEMA_SQL, []);
  }

  async set(userId, plainToken, { opSeq = null } = {}) {
    const uid = normalizeUserId(userId);
    const seqStr = this.#nextSeq(opSeq);
    const { ciphertext, iv, authTag } = encryptToken(plainToken, this.#key, uid);
    const res = await this.#query(
      `INSERT INTO discord_aiboom_tokens (discord_user_id, token_ciphertext, iv, auth_tag, last_op_seq, updated_at)
       VALUES ($1, $2, $3, $4, $5::bigint, now())
       ON CONFLICT (discord_user_id) DO UPDATE SET
         token_ciphertext = EXCLUDED.token_ciphertext,
         iv = EXCLUDED.iv,
         auth_tag = EXCLUDED.auth_tag,
         last_op_seq = EXCLUDED.last_op_seq,
         updated_at = now()
       WHERE discord_aiboom_tokens.last_op_seq < EXCLUDED.last_op_seq`,
      [uid, ciphertext, iv, authTag, seqStr],
    );
    return Number(res?.rowCount || 0) > 0;
  }

  async get(userId) {
    const uid = normalizeUserId(userId);
    const { rows } = await this.#query(
      'SELECT token_ciphertext, iv, auth_tag FROM discord_aiboom_tokens WHERE discord_user_id = $1 AND token_ciphertext IS NOT NULL',
      [uid],
    );
    if (!rows || rows.length === 0) return null;
    const row = rows[0];
    return decryptToken(
      {
        ciphertext: Buffer.from(row.token_ciphertext),
        iv: Buffer.from(row.iv),
        authTag: Buffer.from(row.auth_tag),
      },
      this.#key,
      uid,
    );
  }

  async has(userId) {
    const uid = normalizeUserId(userId);
    const { rows } = await this.#query(
      'SELECT 1 FROM discord_aiboom_tokens WHERE discord_user_id = $1 AND token_ciphertext IS NOT NULL',
      [uid],
    );
    return Boolean(rows && rows.length > 0);
  }

  async getMeta(userId) {
    const uid = normalizeUserId(userId);
    const { rows } = await this.#query(
      'SELECT updated_at FROM discord_aiboom_tokens WHERE discord_user_id = $1 AND token_ciphertext IS NOT NULL',
      [uid],
    );
    if (!rows || rows.length === 0) return { connected: false, updatedAt: null };
    return {
      connected: true,
      updatedAt: new Date(rows[0].updated_at).toISOString(),
    };
  }

  async delete(userId, { opSeq = null } = {}) {
    const uid = normalizeUserId(userId);
    const seqStr = this.#nextSeq(opSeq);
    const hadBefore = await this.has(uid);
    const res = await this.#query(
      `INSERT INTO discord_aiboom_tokens (discord_user_id, token_ciphertext, iv, auth_tag, last_op_seq, updated_at)
       VALUES ($1, NULL, NULL, NULL, $2::bigint, now())
       ON CONFLICT (discord_user_id) DO UPDATE SET
         token_ciphertext = NULL,
         iv = NULL,
         auth_tag = NULL,
         last_op_seq = EXCLUDED.last_op_seq,
         updated_at = now()
       WHERE discord_aiboom_tokens.last_op_seq < EXCLUDED.last_op_seq`,
      [uid, seqStr],
    );
    return { applied: Number(res?.rowCount || 0) > 0, hadToken: hadBefore };
  }

  toJSON() {
    return { store: 'PostgresTokenStore' };
  }

  [Symbol.for('nodejs.util.inspect.custom')]() {
    return '[PostgresTokenStore]';
  }
}

/**
 * Shared pending-quote store (supports multi-instance PostgreSQL deployments as well as in-memory).
 */
export class MemoryPendingQuoteStore {
  #map = new Map();

  async save(pendingId, entry) {
    this.#map.set(pendingId, entry);
  }

  async consume(pendingId, userId, nowMs = Date.now()) {
    for (const [k, v] of this.#map.entries()) {
      if (v.expiresAt <= nowMs) this.#map.delete(k);
    }
    const entry = this.#map.get(pendingId);
    if (!entry) return { status: 'missing' };
    if (entry.userId !== userId) return { status: 'forbidden' };
    this.#map.delete(pendingId);
    return { status: 'ok', entry };
  }
}

export class PostgresPendingQuoteStore {
  #query;

  constructor({ query }) {
    if (typeof query !== 'function') throw new Error('PostgresPendingQuoteStore requires query(sql, params).');
    this.#query = query;
  }

  async save(pendingId, entry) {
    await this.#query(
      `INSERT INTO discord_pending_quotes (pending_id, discord_user_id, payload_json, expires_at)
       VALUES ($1, $2, $3, to_timestamp($4 / 1000.0))`,
      [pendingId, entry.userId, JSON.stringify(entry), entry.expiresAt],
    );
  }

  async consume(pendingId, userId, nowMs = Date.now()) {
    const del = await this.#query(
      `DELETE FROM discord_pending_quotes
        WHERE pending_id = $1 AND discord_user_id = $2 AND expires_at > to_timestamp($3 / 1000.0)
      RETURNING payload_json`,
      [pendingId, userId, nowMs],
    );
    if (del?.rows?.length) {
      return { status: 'ok', entry: JSON.parse(del.rows[0].payload_json) };
    }
    const check = await this.#query(
      'SELECT discord_user_id FROM discord_pending_quotes WHERE pending_id = $1 AND expires_at > to_timestamp($2 / 1000.0)',
      [pendingId, nowMs],
    );
    if (check?.rows?.length && check.rows[0].discord_user_id !== userId) {
      return { status: 'forbidden' };
    }
    return { status: 'missing' };
  }
}

/**
 * Atomic interaction deduplicator.
 * Fail-closed when full with unexpired entries so active IDs are NEVER evicted early.
 */
export class MemoryInteractionDeduplicator {
  #seen = new Map(); // id -> expiresAt
  #ttlMs;
  #maxEntries;

  constructor({ ttlMs = 10 * 60_000, maxEntries = 20_000 } = {}) {
    this.#ttlMs = ttlMs;
    this.#maxEntries = maxEntries;
  }

  async claim(interactionId, nowMs = Date.now()) {
    const id = String(interactionId ?? '').trim();
    if (!id) return false;
    const existing = this.#seen.get(id);
    if (existing !== undefined && existing > nowMs) {
      return false;
    }
    if (this.#seen.size >= this.#maxEntries) {
      for (const [k, exp] of this.#seen.entries()) {
        if (exp <= nowMs) this.#seen.delete(k);
      }
      if (this.#seen.size >= this.#maxEntries) {
        // Fail closed rather than evicting still-valid interaction IDs inside the replay window
        return false;
      }
    }
    this.#seen.set(id, nowMs + this.#ttlMs);
    return true;
  }
}

export class PostgresInteractionDeduplicator {
  #query;

  constructor({ query }) {
    if (typeof query !== 'function') throw new Error('PostgresInteractionDeduplicator requires query(sql, params).');
    this.#query = query;
  }

  async claim(interactionId) {
    const id = String(interactionId ?? '').trim();
    if (!id) return false;
    const res = await this.#query(
      'INSERT INTO discord_processed_interactions (interaction_id) VALUES ($1) ON CONFLICT DO NOTHING',
      [id],
    );
    return Number(res?.rowCount || 0) > 0;
  }
}
