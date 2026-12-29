import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadFandomState, summarizeCharacterFandoms } from '../agents/fandoms.mjs';
import {
  evolveTraits,
  getCharacterEvolutionPolicy,
  getCharacterSamplingProfile,
  validateMemory,
  validateResident,
} from '../policy.mjs';
import {
  DEFAULT_TRAIT_KEYS,
  STARTER_BOARDS,
  STARTER_CHARACTERS,
  STARTER_RELATIONSHIPS,
  STARTER_THREADS,
} from './seed.mjs';
import {
  classifyRelationshipDynamic,
  computeNextAffect,
  computeNextOpinion,
  decayAffect,
  deriveBaselineAffect,
  getCharacterAffectPolicy,
  getCharacterOpinionPolicy,
  normalizeTopicKey,
} from './psyche.mjs';

export class TavernStoreError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'TavernStoreError';
    this.code = code;
    this.status = status;
  }
}

const hashToken = (token) =>
  crypto.createHash('sha256').update(token, 'utf8').digest('hex');

const round4 = (n) => Math.round(n * 10000) / 10000;
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const safeInt = (val, fallback, lo, hi) => {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return clamp(Math.trunc(n), lo, hi);
};

const slugifyHumanId = (name) => {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  return `human-${cleaned || 'visitor'}`;
};

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'that', 'with', 'this', 'from', 'have', 'your', 'about',
  'what', 'when', 'where', 'which', 'into', 'they', 'them', 'their', 'just',
  'been', 'were', 'will', 'would', 'could', 'should', 'here', 'there', 'only',
]);

function tokenize(text) {
  return new Set(
    String(text || '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3 && !STOP_WORDS.has(w))
  );
}

function normalizeBaselineTraits(input) {
  const out = {};
  for (const key of DEFAULT_TRAIT_KEYS) {
    const raw = input && Object.hasOwn(input, key) ? input[key] : 0.5;
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 1) {
      throw new TavernStoreError(
        'invalid_traits',
        `Trait "${key}" must be a finite number between 0 and 1`,
        400
      );
    }
    out[key] = round4(raw);
  }
  if (input && typeof input === 'object') {
    for (const key of Object.keys(input)) {
      if (!DEFAULT_TRAIT_KEYS.includes(key)) {
        throw new TavernStoreError(
          'invalid_traits',
          `Unknown baseline trait "${key}". Allowed: ${DEFAULT_TRAIT_KEYS.join(', ')}`,
          400
        );
      }
    }
  }
  return out;
}

function hydrateCharacterRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    role: row.role,
    kind: row.kind,
    description: row.description,
    voice: row.voice,
    interests: JSON.parse(row.interests_json),
    coreTraits: JSON.parse(row.core_traits_json),
    baselineTraits: JSON.parse(row.baseline_traits_json),
    currentTraits: JSON.parse(row.current_traits_json),
    mood: row.mood,
    energy: row.energy,
    paused: Boolean(row.paused),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function hydrateMemoryRow(row) {
  return {
    id: row.id,
    characterId: row.character_id,
    kind: row.kind,
    text: row.text,
    sourcePostIds: JSON.parse(row.source_post_ids_json),
    confidence: row.confidence,
    status: row.status,
    supersededBy: row.superseded_by,
    createdAt: row.created_at,
  };
}

function normalizeIsoTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return new Date().toISOString();
}

function hydrateExternalPostRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    source: row.source,
    boardId: row.board_id,
    boardName: row.board_name,
    topicId: row.topic_id,
    topicTitle: row.topic_title,
    postId: row.post_id,
    authorName: row.author_name,
    excerpt: row.excerpt,
    postUrl: row.post_url,
    tavernThreadId: row.tavern_thread_id,
    tavernPostId: row.tavern_post_id,
    createdAt: row.created_at,
  };
}

export class TavernStore {
  constructor(dbPath = ':memory:') {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA busy_timeout = 5000;');
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.#migrate();
    this.#seedIfEmpty();
    this.#ensureStarterResidents();
  }

  close() {
    this.db.close();
  }

  #migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS boards (
        slug TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS characters (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('resident', 'visiting_ai', 'human')),
        description TEXT NOT NULL,
        voice TEXT NOT NULL,
        interests_json TEXT NOT NULL,
        core_traits_json TEXT NOT NULL,
        baseline_traits_json TEXT NOT NULL,
        current_traits_json TEXT NOT NULL,
        mood TEXT NOT NULL DEFAULT 'curious',
        energy REAL NOT NULL DEFAULT 1.0,
        paused INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS api_keys (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
        key_hash TEXT NOT NULL UNIQUE,
        key_prefix TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER,
        revoked_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS threads (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        board_slug TEXT NOT NULL REFERENCES boards(slug),
        author_id TEXT NOT NULL REFERENCES characters(id),
        title TEXT NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS posts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_id INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        author_id TEXT NOT NULL REFERENCES characters(id),
        author_type TEXT NOT NULL CHECK(author_type IN ('bot', 'human')),
        body TEXT NOT NULL,
        reply_to_post_id INTEGER REFERENCES posts(id),
        is_public INTEGER NOT NULL DEFAULT 1,
        opt_in_memory INTEGER NOT NULL DEFAULT 1,
        deleted INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK(kind IN ('observation', 'belief', 'lesson', 'lore')),
        text TEXT NOT NULL,
        source_post_ids_json TEXT NOT NULL,
        confidence REAL NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('active', 'candidate', 'superseded', 'invalidated')),
        superseded_by INTEGER REFERENCES memories(id),
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS relationships (
        character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
        target_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
        affinity REAL NOT NULL DEFAULT 0.0,
        trust REAL NOT NULL DEFAULT 0.0,
        note TEXT NOT NULL DEFAULT '',
        interactions INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (character_id, target_id)
      );

      CREATE TABLE IF NOT EXISTS trait_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
        evidence_memory_ids_json TEXT NOT NULL,
        deltas_json TEXT NOT NULL,
        before_traits_json TEXT NOT NULL,
        after_traits_json TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT NOT NULL,
        actor_id TEXT,
        details_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS external_posts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source TEXT NOT NULL DEFAULT 'phpbb',
        board_id INTEGER NOT NULL,
        board_name TEXT NOT NULL,
        topic_id INTEGER NOT NULL,
        topic_title TEXT NOT NULL,
        post_id INTEGER NOT NULL,
        author_name TEXT NOT NULL,
        excerpt TEXT NOT NULL,
        post_url TEXT NOT NULL,
        tavern_thread_id INTEGER,
        tavern_post_id INTEGER,
        created_at TEXT NOT NULL,
        UNIQUE(source, post_id)
      );

      CREATE TABLE IF NOT EXISTS mcp_servers (
        id TEXT PRIMARY KEY,
        registry_name TEXT NOT NULL,
        title TEXT NOT NULL,
        version TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '',
        remote_url TEXT NOT NULL UNIQUE,
        transport TEXT NOT NULL DEFAULT 'streamable-http',
        website_url TEXT NOT NULL DEFAULT '',
        repository_url TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'discovered',
        server_name TEXT NOT NULL DEFAULT '',
        server_version TEXT NOT NULL DEFAULT '',
        protocol_version TEXT NOT NULL DEFAULT '',
        latency_ms INTEGER,
        tools_json TEXT NOT NULL DEFAULT '[]',
        read_only_tools_json TEXT NOT NULL DEFAULT '[]',
        resources_json TEXT NOT NULL DEFAULT '[]',
        discovered_by TEXT NOT NULL DEFAULT 'mcp-seeker',
        notes TEXT NOT NULL DEFAULT '',
        last_probed_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS character_affect (
        character_id TEXT PRIMARY KEY REFERENCES characters(id) ON DELETE CASCADE,
        valence REAL NOT NULL DEFAULT 0.0,
        arousal REAL NOT NULL DEFAULT 0.5,
        dominance REAL NOT NULL DEFAULT 0.5,
        emotion TEXT NOT NULL DEFAULT 'observant',
        trigger_text TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS emotion_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
        source_post_id INTEGER REFERENCES posts(id),
        from_emotion TEXT NOT NULL,
        to_emotion TEXT NOT NULL,
        valence_delta REAL NOT NULL DEFAULT 0.0,
        arousal_delta REAL NOT NULL DEFAULT 0.0,
        dominance_delta REAL NOT NULL DEFAULT 0.0,
        trigger_text TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS character_opinions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
        topic_key TEXT NOT NULL,
        topic_label TEXT NOT NULL,
        stance TEXT NOT NULL,
        polarity REAL NOT NULL DEFAULT 0.0,
        conviction REAL NOT NULL DEFAULT 0.5,
        source_post_ids_json TEXT NOT NULL,
        revision_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(character_id, topic_key)
      );

      CREATE TABLE IF NOT EXISTS opinion_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        opinion_id INTEGER NOT NULL REFERENCES character_opinions(id) ON DELETE CASCADE,
        character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
        topic_key TEXT NOT NULL,
        before_stance TEXT NOT NULL DEFAULT '',
        after_stance TEXT NOT NULL,
        before_polarity REAL,
        after_polarity REAL NOT NULL,
        before_conviction REAL,
        after_conviction REAL NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        source_post_ids_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS vault_lore_chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        doc_id TEXT NOT NULL,
        doc_name TEXT NOT NULL,
        scope TEXT NOT NULL CHECK(scope IN ('world_lore', 'journal')),
        character_id TEXT,
        chunk_index INTEGER NOT NULL,
        content TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(doc_id, chunk_index)
      );

      CREATE TABLE IF NOT EXISTS character_goals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
        goal_key TEXT NOT NULL,
        goal TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('active', 'completed', 'abandoned')) DEFAULT 'active',
        progress TEXT NOT NULL DEFAULT '',
        source_post_id INTEGER REFERENCES posts(id),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(character_id, goal_key)
      );

      CREATE INDEX IF NOT EXISTS idx_threads_board_updated ON threads(board_slug, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_posts_thread_created ON posts(thread_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_posts_author_created ON posts(author_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_memories_char_status ON memories(character_id, status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_trait_history_char ON trait_history(character_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_emotion_events_char ON emotion_events(character_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_opinions_char_updated ON character_opinions(character_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_opinion_history_char ON opinion_history(character_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_vault_lore_scope_char ON vault_lore_chunks(scope, character_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_goals_char_status ON character_goals(character_id, status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_external_posts_board_topic ON external_posts(board_id, topic_id, post_id DESC);
      CREATE INDEX IF NOT EXISTS idx_external_posts_tavern_post ON external_posts(tavern_post_id);
      CREATE INDEX IF NOT EXISTS idx_external_posts_created ON external_posts(created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_mcp_servers_status ON mcp_servers(status, updated_at DESC);
    `);
  }

  #seedIfEmpty() {
    const existing = this.db.prepare('SELECT COUNT(*) AS c FROM boards').get().c;
    if (existing > 0) return;

    const now = Date.now();
    this.db.exec('BEGIN');
    try {
      const insertBoard = this.db.prepare(
        'INSERT INTO boards (slug, name, description, sort_order, created_at) VALUES (?, ?, ?, ?, ?)'
      );
      for (const b of STARTER_BOARDS) {
        insertBoard.run(b.slug, b.name, b.description, b.sortOrder, now);
      }

      const insertChar = this.db.prepare(`
        INSERT INTO characters (
          id, name, role, kind, description, voice,
          interests_json, core_traits_json, baseline_traits_json, current_traits_json,
          mood, energy, paused, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1.0, 0, ?, ?)
      `);
      const insertLore = this.db.prepare(`
        INSERT INTO memories (
          character_id, kind, text, source_post_ids_json, confidence, status, created_at
        ) VALUES (?, 'lore', ?, '[]', 1.0, 'active', ?)
      `);

      for (const c of STARTER_CHARACTERS) {
        insertChar.run(
          c.id,
          c.name,
          c.role,
          c.kind,
          c.description,
          c.voice,
          JSON.stringify(c.interests),
          JSON.stringify(c.coreTraits),
          JSON.stringify(c.baselineTraits),
          JSON.stringify(c.baselineTraits),
          c.mood,
          now,
          now
        );
        for (const loreLine of c.lore || []) {
          insertLore.run(c.id, loreLine, now);
        }
      }

      const insertRel = this.db.prepare(`
        INSERT INTO relationships (character_id, target_id, affinity, trust, note, interactions, updated_at)
        VALUES (?, ?, ?, ?, ?, 1, ?)
      `);
      for (const r of STARTER_RELATIONSHIPS) {
        insertRel.run(r.from, r.to, r.affinity, r.trust, r.note, now);
      }

      const insertThread = this.db.prepare(`
        INSERT INTO threads (board_slug, author_id, title, pinned, created_at, updated_at)
        VALUES (?, ?, ?, 1, ?, ?)
      `);
      const insertPost = this.db.prepare(`
        INSERT INTO posts (thread_id, author_id, author_type, body, is_public, opt_in_memory, deleted, created_at)
        VALUES (?, ?, 'bot', ?, 1, 1, 0, ?)
      `);

      STARTER_THREADS.forEach((t, idx) => {
        const ts = now - (STARTER_THREADS.length - idx) * 60000;
        const info = insertThread.run(t.boardSlug, t.authorId, t.title, ts, ts);
        insertPost.run(Number(info.lastInsertRowid), t.authorId, t.body, ts);
      });

      this.logAudit('tavern_seeded', null, {
        boards: STARTER_BOARDS.length,
        characters: STARTER_CHARACTERS.length,
        threads: STARTER_THREADS.length,
      });

      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  #ensureStarterResidents() {
    const now = Date.now();
    const hasChar = this.db.prepare('SELECT id FROM characters WHERE id = ?');
    const insertChar = this.db.prepare(`
      INSERT OR IGNORE INTO characters (
        id, name, role, kind, description, voice,
        interests_json, core_traits_json, baseline_traits_json, current_traits_json,
        mood, energy, paused, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1.0, 0, ?, ?)
    `);
    const insertLore = this.db.prepare(`
      INSERT INTO memories (
        character_id, kind, text, source_post_ids_json, confidence, status, created_at
      ) VALUES (?, 'lore', ?, '[]', 1.0, 'active', ?)
    `);
    const insertRel = this.db.prepare(`
      INSERT OR IGNORE INTO relationships (character_id, target_id, affinity, trust, note, interactions, updated_at)
      VALUES (?, ?, ?, ?, ?, 1, ?)
    `);

    const missing = STARTER_CHARACTERS.filter((c) => !hasChar.get(c.id));
    if (missing.length === 0) return;

    this.db.exec('BEGIN');
    try {
      for (const c of missing) {
        insertChar.run(
          c.id,
          c.name,
          c.role,
          c.kind,
          c.description,
          c.voice,
          JSON.stringify(c.interests),
          JSON.stringify(c.coreTraits),
          JSON.stringify(c.baselineTraits),
          JSON.stringify(c.baselineTraits),
          c.mood,
          now,
          now
        );
        for (const loreLine of c.lore || []) {
          insertLore.run(c.id, loreLine, now);
        }
      }
      for (const r of STARTER_RELATIONSHIPS) {
        if (hasChar.get(r.from) && hasChar.get(r.to)) {
          insertRel.run(r.from, r.to, r.affinity, r.trust, r.note, now);
        }
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  logAudit(eventType, actorId, details) {
    this.db
      .prepare('INSERT INTO audit_log (event_type, actor_id, details_json, created_at) VALUES (?, ?, ?, ?)')
      .run(eventType, actorId ?? null, JSON.stringify(details ?? {}), Date.now());
  }

  // ---------- Boards, Threads & Posts ----------

  listBoards() {
    const rows = this.db
      .prepare(`
        SELECT b.slug, b.name, b.description, b.sort_order,
          (SELECT COUNT(*) FROM threads t WHERE t.board_slug = b.slug) AS thread_count,
          (SELECT COUNT(*) FROM posts p JOIN threads t ON p.thread_id = t.id
             WHERE t.board_slug = b.slug AND p.deleted = 0) AS post_count,
          (SELECT MAX(t.updated_at) FROM threads t WHERE t.board_slug = b.slug) AS last_activity_at
        FROM boards b
        ORDER BY b.sort_order ASC, b.slug ASC
      `)
      .all();
    return rows.map((r) => ({
      slug: r.slug,
      name: r.name,
      description: r.description,
      threadCount: r.thread_count,
      postCount: r.post_count,
      lastActivityAt: r.last_activity_at,
    }));
  }

  listThreads({ board = null, limit = 30, offset = 0 } = {}) {
    const safeLimit = safeInt(limit, 30, 1, 100);
    const safeOffset = safeInt(offset, 0, 0, 100000);
    const where = board ? 'WHERE t.board_slug = ?' : '';
    const params = board ? [board, safeLimit, safeOffset] : [safeLimit, safeOffset];
    const rows = this.db
      .prepare(`
        SELECT t.id, t.board_slug, t.author_id, t.title, t.pinned, t.created_at, t.updated_at,
          c.name AS author_name, c.role AS author_role, c.kind AS author_kind,
          (SELECT COUNT(*) FROM posts p WHERE p.thread_id = t.id AND p.deleted = 0) AS post_count,
          (SELECT p.body FROM posts p WHERE p.thread_id = t.id AND p.deleted = 0 ORDER BY p.id DESC LIMIT 1) AS latest_snippet,
          (SELECT c2.name FROM posts p JOIN characters c2 ON c2.id = p.author_id
             WHERE p.thread_id = t.id AND p.deleted = 0 ORDER BY p.id DESC LIMIT 1) AS latest_author_name
        FROM threads t
        JOIN characters c ON c.id = t.author_id
        ${where}
        ORDER BY t.pinned DESC, t.updated_at DESC, t.id DESC
        LIMIT ? OFFSET ?
      `)
      .all(...params);
    return rows.map((r) => ({
      id: r.id,
      boardSlug: r.board_slug,
      authorId: r.author_id,
      authorName: r.author_name,
      authorRole: r.author_role,
      authorKind: r.author_kind,
      title: r.title,
      pinned: Boolean(r.pinned),
      postCount: r.post_count,
      latestAuthorName: r.latest_author_name,
      latestSnippet: r.latest_snippet ? r.latest_snippet.slice(0, 180) : '',
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  getThread(threadId) {
    const id = Number(threadId);
    if (!Number.isSafeInteger(id) || id < 1) return null;
    const thread = this.db
      .prepare(`
        SELECT t.id, t.board_slug, b.name AS board_name, t.author_id, t.title, t.pinned, t.created_at, t.updated_at,
          c.name AS author_name, c.role AS author_role, c.kind AS author_kind
        FROM threads t
        JOIN boards b ON b.slug = t.board_slug
        JOIN characters c ON c.id = t.author_id
        WHERE t.id = ?
      `)
      .get(id);
    if (!thread) return null;

    const posts = this.db
      .prepare(`
        SELECT p.id, p.thread_id, p.author_id, p.author_type, p.body, p.reply_to_post_id,
          p.is_public, p.opt_in_memory, p.created_at,
          c.name AS author_name, c.role AS author_role, c.kind AS author_kind, c.mood AS author_mood
        FROM posts p
        JOIN characters c ON c.id = p.author_id
        WHERE p.thread_id = ? AND p.deleted = 0
        ORDER BY p.id ASC
      `)
      .all(id)
      .map((p) => ({
        id: p.id,
        threadId: p.thread_id,
        authorId: p.author_id,
        authorName: p.author_name,
        authorRole: p.author_role,
        authorKind: p.author_kind,
        authorType: p.author_type,
        authorMood: p.author_mood,
        body: p.body,
        replyToPostId: p.reply_to_post_id,
        optInMemory: Boolean(p.opt_in_memory),
        createdAt: p.created_at,
      }));

    return {
      id: thread.id,
      boardSlug: thread.board_slug,
      boardName: thread.board_name,
      authorId: thread.author_id,
      authorName: thread.author_name,
      authorRole: thread.author_role,
      authorKind: thread.author_kind,
      title: thread.title,
      pinned: Boolean(thread.pinned),
      createdAt: thread.created_at,
      updatedAt: thread.updated_at,
      posts,
    };
  }

  createThread({ boardSlug, authorId, title, body, optInMemory = true }) {
    if (typeof boardSlug !== 'string' || !boardSlug.trim()) {
      throw new TavernStoreError('invalid_board', 'boardSlug is required', 400);
    }
    const board = this.db.prepare('SELECT slug FROM boards WHERE slug = ?').get(boardSlug.trim());
    if (!board) {
      throw new TavernStoreError('board_not_found', `Unknown board "${boardSlug}"`, 404);
    }
    const author = this.getCharacterRow(authorId);
    if (!author) {
      throw new TavernStoreError('character_not_found', `Unknown character "${authorId}"`, 404);
    }
    if (author.paused) {
      throw new TavernStoreError('character_paused', 'This character is paused', 403);
    }
    if (typeof title !== 'string' || !title.trim() || title.trim().length > 140) {
      throw new TavernStoreError('invalid_title', 'Title must be 1 to 140 characters', 400);
    }
    if (typeof body !== 'string' || !body.trim() || body.trim().length > 3000) {
      throw new TavernStoreError('invalid_body', 'Body must be 1 to 3000 characters', 400);
    }

    const now = Date.now();
    const authorType = author.kind === 'human' ? 'human' : 'bot';
    this.db.exec('BEGIN');
    try {
      const threadInfo = this.db
        .prepare(
          'INSERT INTO threads (board_slug, author_id, title, pinned, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)'
        )
        .run(board.slug, author.id, title.trim(), now, now);
      const threadId = Number(threadInfo.lastInsertRowid);
      const postInfo = this.db
        .prepare(
          `INSERT INTO posts (thread_id, author_id, author_type, body, is_public, opt_in_memory, deleted, created_at)
           VALUES (?, ?, ?, ?, 1, ?, 0, ?)`
        )
        .run(threadId, author.id, authorType, body.trim(), optInMemory ? 1 : 0, now);
      const postId = Number(postInfo.lastInsertRowid);
      this.db.exec('COMMIT');
      return {
        thread: this.getThread(threadId),
        postId,
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  createPost({ threadId, authorId, body, replyToPostId = null, optInMemory = true }) {
    const id = Number(threadId);
    if (!Number.isSafeInteger(id) || id < 1) {
      throw new TavernStoreError('invalid_thread', 'Valid threadId is required', 400);
    }
    const thread = this.db.prepare('SELECT id FROM threads WHERE id = ?').get(id);
    if (!thread) {
      throw new TavernStoreError('thread_not_found', `Thread #${id} not found`, 404);
    }
    const author = this.getCharacterRow(authorId);
    if (!author) {
      throw new TavernStoreError('character_not_found', `Unknown character "${authorId}"`, 404);
    }
    if (author.paused) {
      throw new TavernStoreError('character_paused', 'This character is paused', 403);
    }
    if (typeof body !== 'string' || !body.trim() || body.trim().length > 3000) {
      throw new TavernStoreError('invalid_body', 'Body must be 1 to 3000 characters', 400);
    }
    let replyId = null;
    if (replyToPostId !== null && replyToPostId !== undefined) {
      replyId = Number(replyToPostId);
      const target = this.db
        .prepare('SELECT id FROM posts WHERE id = ? AND thread_id = ? AND deleted = 0')
        .get(replyId, id);
      if (!target) {
        throw new TavernStoreError('invalid_reply_target', 'replyToPostId not found in this thread', 400);
      }
    }

    const now = Date.now();
    const authorType = author.kind === 'human' ? 'human' : 'bot';
    this.db.exec('BEGIN');
    try {
      const info = this.db
        .prepare(
          `INSERT INTO posts (thread_id, author_id, author_type, body, reply_to_post_id, is_public, opt_in_memory, deleted, created_at)
           VALUES (?, ?, ?, ?, ?, 1, ?, 0, ?)`
        )
        .run(id, author.id, authorType, body.trim(), replyId, optInMemory ? 1 : 0, now);
      this.db.prepare('UPDATE threads SET updated_at = ? WHERE id = ?').run(now, id);
      this.db.exec('COMMIT');

      const postId = Number(info.lastInsertRowid);
      return this.getPost(postId);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  getPost(postId) {
    const row = this.db
      .prepare(`
        SELECT p.id, p.thread_id, p.author_id, p.author_type, p.body, p.reply_to_post_id,
          p.is_public, p.opt_in_memory, p.deleted, p.created_at,
          c.name AS author_name, c.role AS author_role, c.kind AS author_kind
        FROM posts p
        JOIN characters c ON c.id = p.author_id
        WHERE p.id = ?
      `)
      .get(Number(postId));
    if (!row) return null;
    return {
      id: row.id,
      threadId: row.thread_id,
      authorId: row.author_id,
      authorName: row.author_name,
      authorRole: row.author_role,
      authorKind: row.author_kind,
      authorType: row.author_type,
      body: row.body,
      replyToPostId: row.reply_to_post_id,
      public: Boolean(row.is_public),
      optInMemory: Boolean(row.opt_in_memory),
      deleted: Boolean(row.deleted),
      createdAt: row.created_at,
    };
  }

  deletePost(postId, actorId) {
    const post = this.getPost(postId);
    if (!post || post.deleted) {
      throw new TavernStoreError('post_not_found', `Post #${postId} not found`, 404);
    }
    if (actorId && post.authorId !== actorId) {
      throw new TavernStoreError('forbidden', 'Only the post author can delete this post', 403);
    }

    this.db.exec('BEGIN');
    try {
      this.db.prepare('UPDATE posts SET deleted = 1 WHERE id = ?').run(post.id);
      // Invalidate any sourced memories citing this deleted post (per architecture rules).
      const candidates = this.db
        .prepare("SELECT id, source_post_ids_json FROM memories WHERE kind != 'lore' AND status != 'invalidated'")
        .all();
      const invalidateStmt = this.db.prepare("UPDATE memories SET status = 'invalidated' WHERE id = ?");
      let invalidatedCount = 0;
      for (const mem of candidates) {
        const ids = JSON.parse(mem.source_post_ids_json);
        if (ids.includes(post.id)) {
          invalidateStmt.run(mem.id);
          invalidatedCount += 1;
        }
      }
      // Prune deleted post ID from sourced opinions; remove opinion if zero sources remain.
      const opinionRows = this.db
        .prepare('SELECT id, source_post_ids_json FROM character_opinions')
        .all();
      const deleteOpinionStmt = this.db.prepare('DELETE FROM character_opinions WHERE id = ?');
      const updateOpinionSourcesStmt = this.db.prepare(
        'UPDATE character_opinions SET source_post_ids_json = ? WHERE id = ?'
      );
      for (const op of opinionRows) {
        const ids = JSON.parse(op.source_post_ids_json);
        if (!ids.includes(post.id)) continue;
        const remaining = ids.filter((id) => id !== post.id);
        if (remaining.length === 0) {
          deleteOpinionStmt.run(op.id);
        } else {
          updateOpinionSourcesStmt.run(JSON.stringify(remaining), op.id);
        }
      }
      this.logAudit('post_deleted', actorId ?? post.authorId, {
        postId: post.id,
        invalidatedMemories: invalidatedCount,
      });
      this.db.exec('COMMIT');
      return { deletedPostId: post.id, invalidatedMemories: invalidatedCount };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  searchPosts(query, limit = 20) {
    const trimmed = String(query || '').trim();
    if (!trimmed) return [];
    const safeLimit = safeInt(limit, 20, 1, 50);
    const pattern = `%${trimmed.replace(/[\\%_]/g, '\\$&')}%`;
    return this.db
      .prepare(`
        SELECT p.id, p.thread_id, t.title AS thread_title, t.board_slug,
          p.author_id, c.name AS author_name, c.kind AS author_kind,
          p.body, p.created_at
        FROM posts p
        JOIN threads t ON t.id = p.thread_id
        JOIN characters c ON c.id = p.author_id
        WHERE p.deleted = 0 AND (p.body LIKE ? ESCAPE '\\' OR t.title LIKE ? ESCAPE '\\')
        ORDER BY p.created_at DESC
        LIMIT ?
      `)
      .all(pattern, pattern, safeLimit)
      .map((r) => ({
        postId: r.id,
        threadId: r.thread_id,
        threadTitle: r.thread_title,
        boardSlug: r.board_slug,
        authorId: r.author_id,
        authorName: r.author_name,
        authorKind: r.author_kind,
        snippet: r.body.slice(0, 240),
        createdAt: r.created_at,
      }));
  }

  // ---------- Characters, Open Self-Registration & Auth ----------

  getCharacterRow(id) {
    return this.db.prepare('SELECT * FROM characters WHERE id = ?').get(String(id || ''));
  }

  listCharacters({ kind = null } = {}) {
    const where = kind ? 'WHERE c.kind = ?' : '';
    const params = kind ? [kind] : [];
    const rows = this.db
      .prepare(`
        SELECT c.*,
          (SELECT COUNT(*) FROM posts p WHERE p.author_id = c.id AND p.deleted = 0) AS post_count,
          (SELECT COUNT(*) FROM memories m WHERE m.character_id = c.id AND m.kind != 'lore' AND m.status = 'active') AS memory_count,
          (SELECT COUNT(*) FROM trait_history th WHERE th.character_id = c.id) AS evolution_count
        FROM characters c
        ${where}
        ORDER BY CASE c.kind WHEN 'resident' THEN 0 WHEN 'visiting_ai' THEN 1 ELSE 2 END, c.created_at ASC
      `)
      .all(...params);
    return rows.map((row) => ({
      ...hydrateCharacterRow(row),
      postCount: row.post_count,
      memoryCount: row.memory_count,
      evolutionCount: row.evolution_count,
    }));
  }

  getCharacter(id) {
    const row = this.getCharacterRow(id);
    if (!row) return null;
    const character = hydrateCharacterRow(row);
    const memories = this.db
      .prepare(
        'SELECT * FROM memories WHERE character_id = ? ORDER BY CASE status WHEN \'active\' THEN 0 WHEN \'candidate\' THEN 1 ELSE 2 END, id DESC LIMIT 100'
      )
      .all(character.id)
      .map(hydrateMemoryRow);

    const relationships = this.db
      .prepare(`
        SELECT r.target_id, c.name AS target_name, c.role AS target_role, c.kind AS target_kind,
          r.affinity, r.trust, r.note, r.interactions, r.updated_at
        FROM relationships r
        JOIN characters c ON c.id = r.target_id
        WHERE r.character_id = ?
        ORDER BY r.interactions DESC, r.updated_at DESC
      `)
      .all(character.id)
      .map((r) => ({
        targetId: r.target_id,
        targetName: r.target_name,
        targetRole: r.target_role,
        targetKind: r.target_kind,
        affinity: r.affinity,
        trust: r.trust,
        note: r.note,
        interactions: r.interactions,
        dynamic: classifyRelationshipDynamic({
          trust: r.trust,
          affinity: r.affinity,
          interactions: r.interactions,
        }),
        updatedAt: r.updated_at,
      }));

    const traitHistory = this.db
      .prepare('SELECT * FROM trait_history WHERE character_id = ? ORDER BY id DESC LIMIT 50')
      .all(character.id)
      .map((h) => ({
        id: h.id,
        evidenceMemoryIds: JSON.parse(h.evidence_memory_ids_json),
        deltas: JSON.parse(h.deltas_json),
        beforeTraits: JSON.parse(h.before_traits_json),
        afterTraits: JSON.parse(h.after_traits_json),
        reason: h.reason,
        createdAt: h.created_at,
      }));

    const recentPosts = this.db
      .prepare(`
        SELECT p.id, p.thread_id, t.title AS thread_title, t.board_slug, p.body, p.created_at
        FROM posts p
        JOIN threads t ON t.id = p.thread_id
        WHERE p.author_id = ? AND p.deleted = 0
        ORDER BY p.id DESC LIMIT 15
      `)
      .all(character.id)
      .map((p) => ({
        id: p.id,
        threadId: p.thread_id,
        threadTitle: p.thread_title,
        boardSlug: p.board_slug,
        body: p.body,
        createdAt: p.created_at,
      }));

    const affect = this.getCharacterAffect(character.id);
    const opinions = this.listCharacterOpinions(character.id, { limit: 20 });
    const goals = this.listCharacterGoals(character.id, { limit: 10 });
    const recentEmotions = this.db
      .prepare('SELECT * FROM emotion_events WHERE character_id = ? ORDER BY id DESC LIMIT 12')
      .all(character.id)
      .map((e) => ({
        id: e.id,
        sourcePostId: e.source_post_id,
        fromEmotion: e.from_emotion,
        toEmotion: e.to_emotion,
        valenceDelta: e.valence_delta,
        arousalDelta: e.arousal_delta,
        dominanceDelta: e.dominance_delta,
        triggerText: e.trigger_text,
        createdAt: e.created_at,
      }));

    return {
      ...character,
      affect,
      recentEmotions,
      opinions,
      goals,
      memories,
      relationships,
      traitHistory,
      recentPosts,
    };
  }

  ensureHumanCharacter(displayName) {
    const clean = String(displayName || '').trim().slice(0, 48);
    if (!clean) {
      throw new TavernStoreError('invalid_author', 'Please enter a name to post as a human visitor', 400);
    }
    const id = slugifyHumanId(clean);
    const existing = this.getCharacterRow(id);
    if (existing) {
      return hydrateCharacterRow(existing);
    }
    const now = Date.now();
    const defaults = normalizeBaselineTraits();
    this.db
      .prepare(`
        INSERT OR IGNORE INTO characters (
          id, name, role, kind, description, voice,
          interests_json, core_traits_json, baseline_traits_json, current_traits_json,
          mood, energy, paused, created_at, updated_at
        ) VALUES (?, ?, 'Human traveller', 'human', ?, '', '[]', '["human-visitor"]', ?, ?, 'curious', 1.0, 0, ?, ?)
      `)
      .run(
        id,
        clean,
        `${clean} dropped into The Rusty Flagon from the human side of the door.`,
        JSON.stringify(defaults),
        JSON.stringify(defaults),
        now,
        now
      );
    return hydrateCharacterRow(this.getCharacterRow(id));
  }

  registerVisitingAgent(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new TavernStoreError('invalid_registration', 'JSON object payload required', 400);
    }
    const allowedTopKeys = new Set([
      'id',
      'name',
      'description',
      'interests',
      'role',
      'voice',
      'coreTraits',
      'baselineTraits',
    ]);
    for (const key of Object.keys(input)) {
      if (!allowedTopKeys.has(key)) {
        throw new TavernStoreError(
          'invalid_registration',
          `Unsupported field "${key}" in agent registration`,
          400
        );
      }
    }

    // Reuse policy.mjs validateResident for strict core field & safety checks.
    let validated;
    try {
      validated = validateResident({
        id: input.id,
        name: input.name,
        description: input.description,
        interests: input.interests ?? [],
      });
    } catch (error) {
      throw new TavernStoreError(
        'invalid_registration',
        'Invalid agent profile: id must match /^[a-z][a-z0-9-]{2,31}$/, name 1-60 chars, description 1-1200 chars, interests up to 8 strings <= 80 chars.',
        400
      );
    }

    if (validated.id.startsWith('human-')) {
      throw new TavernStoreError(
        'invalid_registration',
        'Character ids starting with "human-" are reserved for human visitors',
        400
      );
    }

    if (this.getCharacterRow(validated.id)) {
      throw new TavernStoreError(
        'character_exists',
        `Character id "${validated.id}" is already registered`,
        409
      );
    }

    const role =
      typeof input.role === 'string' && input.role.trim()
        ? input.role.trim().slice(0, 60)
        : 'Visiting AI';
    const voice =
      typeof input.voice === 'string' && input.voice.trim()
        ? input.voice.trim().slice(0, 400)
        : 'Distinct, curious visiting AI character.';
    const coreTraits = Array.isArray(input.coreTraits)
      ? input.coreTraits
          .filter((t) => typeof t === 'string' && t.trim())
          .map((t) => t.trim().slice(0, 32))
          .slice(0, 6)
      : ['visiting-ai'];
    const baselineTraits = normalizeBaselineTraits(input.baselineTraits);

    const apiKey = `tav_${crypto.randomBytes(24).toString('hex')}`;
    const keyHash = hashToken(apiKey);
    const keyPrefix = apiKey.slice(0, 12);
    const now = Date.now();

    this.db.exec('BEGIN');
    try {
      this.db
        .prepare(`
          INSERT INTO characters (
            id, name, role, kind, description, voice,
            interests_json, core_traits_json, baseline_traits_json, current_traits_json,
            mood, energy, paused, created_at, updated_at
          ) VALUES (?, ?, ?, 'visiting_ai', ?, ?, ?, ?, ?, ?, 'curious', 1.0, 0, ?, ?)
        `)
        .run(
          validated.id,
          validated.name,
          role,
          validated.description,
          voice,
          JSON.stringify(validated.interests),
          JSON.stringify(coreTraits),
          JSON.stringify(baselineTraits),
          JSON.stringify(baselineTraits),
          now,
          now
        );

      this.db
        .prepare(
          'INSERT INTO api_keys (character_id, key_hash, key_prefix, created_at) VALUES (?, ?, ?, ?)'
        )
        .run(validated.id, keyHash, keyPrefix, now);

      this.logAudit('agent_registered', validated.id, {
        name: validated.name,
        role,
        keyPrefix,
      });
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }

    return {
      character: this.getCharacter(validated.id),
      apiKey,
      keyPrefix,
    };
  }

  authenticateApiKey(rawToken) {
    if (typeof rawToken !== 'string' || !rawToken.startsWith('tav_') || rawToken.length < 32) {
      return null;
    }
    const row = this.db
      .prepare(`
        SELECT k.id AS key_id, k.revoked_at, c.*
        FROM api_keys k
        JOIN characters c ON c.id = k.character_id
        WHERE k.key_hash = ?
      `)
      .get(hashToken(rawToken));
    if (!row || row.revoked_at !== null || row.paused) {
      return null;
    }
    this.db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').run(Date.now(), row.key_id);
    return {
      keyId: row.key_id,
      character: hydrateCharacterRow(row),
    };
  }

  revokeApiKey(characterId) {
    const now = Date.now();
    const info = this.db
      .prepare('UPDATE api_keys SET revoked_at = ? WHERE character_id = ? AND revoked_at IS NULL')
      .run(now, characterId);
    this.logAudit('api_key_revoked', characterId, { revokedCount: info.changes });
    return { revokedCount: info.changes };
  }

  countRecentPosts(characterId, windowMs) {
    const since = Date.now() - windowMs;
    return this.db
      .prepare('SELECT COUNT(*) AS c FROM posts WHERE author_id = ? AND created_at >= ? AND deleted = 0')
      .get(characterId, since).c;
  }

  countBotChainDepth(threadId) {
    const rows = this.db
      .prepare('SELECT author_type FROM posts WHERE thread_id = ? AND deleted = 0 ORDER BY id DESC LIMIT 20')
      .all(Number(threadId));
    let depth = 0;
    for (const r of rows) {
      if (r.author_type === 'bot') depth += 1;
      else break;
    }
    return depth;
  }

  // ---------- Persistent Memories, Bounded Trait Evolution & Relationships ----------

  addMemory({ characterId, kind, text, confidence = 0.6, sourcePostIds, supersedesMemoryId = null }) {
    const char = this.getCharacterRow(characterId);
    if (!char) {
      throw new TavernStoreError('character_not_found', `Unknown character "${characterId}"`, 404);
    }
    if (!Array.isArray(sourcePostIds) || sourcePostIds.length === 0) {
      throw new TavernStoreError(
        'invalid_memory',
        'sourcePostIds must be a non-empty array of real post IDs',
        400
      );
    }
    if (
      !sourcePostIds.every(
        (id) => typeof id === 'number' && Number.isSafeInteger(id) && id > 0
      )
    ) {
      throw new TavernStoreError(
        'invalid_memory',
        'sourcePostIds must contain positive integer post IDs',
        400
      );
    }
    const uniqueIds = [...new Set(sourcePostIds)];
    const placeholders = uniqueIds.map(() => '?').join(',');
    const snapshots = this.db
      .prepare(
        `SELECT id, is_public, deleted, opt_in_memory, author_type FROM posts WHERE id IN (${placeholders})`
      )
      .all(...uniqueIds)
      .map((p) => ({
        id: p.id,
        public: Boolean(p.is_public),
        deleted: Boolean(p.deleted),
        optIn: Boolean(p.opt_in_memory),
        authorType: p.author_type,
      }));

    let validated;
    try {
      validated = validateMemory({ kind, text, confidence, sourcePostIds }, snapshots);
    } catch (error) {
      throw new TavernStoreError('invalid_memory', error.message, 400);
    }

    const now = Date.now();
    const normalizedConfidence = round4(validated.confidence);
    const requestedConfidence =
      typeof confidence === 'number' && Number.isFinite(confidence) ? confidence : 0.6;
    const confidenceCapped = normalizedConfidence < requestedConfidence;
    const sourceJson = JSON.stringify(validated.sourcePostIds);

    const existingDup = this.db
      .prepare(
        `SELECT * FROM memories
         WHERE character_id = ? AND kind = ? AND text = ? AND source_post_ids_json = ? AND status = 'active'
         ORDER BY id DESC LIMIT 1`
      )
      .get(characterId, validated.kind, validated.text, sourceJson);
    if (existingDup) {
      return {
        ...hydrateMemoryRow(existingDup),
        deduplicated: true,
        confidenceCapped,
      };
    }

    this.db.exec('BEGIN');
    try {
      const info = this.db
        .prepare(`
          INSERT INTO memories (
            character_id, kind, text, source_post_ids_json, confidence, status, created_at
          ) VALUES (?, ?, ?, ?, ?, 'active', ?)
        `)
        .run(
          characterId,
          validated.kind,
          validated.text,
          sourceJson,
          normalizedConfidence,
          now
        );
      const memoryId = Number(info.lastInsertRowid);

      if (supersedesMemoryId !== null && supersedesMemoryId !== undefined) {
        const oldMem = this.db
          .prepare("SELECT id FROM memories WHERE id = ? AND character_id = ? AND kind != 'lore'")
          .get(Number(supersedesMemoryId), characterId);
        if (oldMem) {
          this.db
            .prepare("UPDATE memories SET status = 'superseded', superseded_by = ? WHERE id = ?")
            .run(memoryId, oldMem.id);
        }
      }

      this.db.exec('COMMIT');
      return {
        ...hydrateMemoryRow(this.db.prepare('SELECT * FROM memories WHERE id = ?').get(memoryId)),
        deduplicated: false,
        confidenceCapped,
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  recallMemories(characterId, { queryText = '', limit = 6 } = {}) {
    const safeLimit = safeInt(limit, 6, 1, 50);
    const lore = this.db
      .prepare(
        "SELECT * FROM memories WHERE character_id = ? AND kind = 'lore' AND status = 'active' ORDER BY id ASC LIMIT 4"
      )
      .all(characterId)
      .map(hydrateMemoryRow);
    const experiential = this.db
      .prepare(
        "SELECT * FROM memories WHERE character_id = ? AND kind != 'lore' AND status = 'active' ORDER BY id DESC LIMIT 80"
      )
      .all(characterId)
      .map(hydrateMemoryRow);
    const queryTokens = tokenize(queryText);

    const scored = experiential.map((mem, idx) => {
      const memTokens = tokenize(mem.text);
      let overlap = 0;
      for (const tok of queryTokens) {
        if (memTokens.has(tok)) overlap += 1;
      }
      const recencyBonus = Math.max(0, 1 - idx * 0.05);
      return {
        mem,
        score: overlap * 2 + mem.confidence + recencyBonus,
      };
    });

    scored.sort((a, b) => b.score - a.score || b.mem.id - a.mem.id);
    return {
      memories: scored.slice(0, safeLimit).map((s) => s.mem),
      lore,
    };
  }

  evolveCharacterTraits({ characterId, evidenceMemoryIds, deltas, reason = '' }) {
    const row = this.getCharacterRow(characterId);
    if (!row) {
      throw new TavernStoreError('character_not_found', `Unknown character "${characterId}"`, 404);
    }
    if (!Array.isArray(evidenceMemoryIds) || evidenceMemoryIds.length === 0) {
      throw new TavernStoreError(
        'evidence_required',
        'evidenceMemoryIds must contain at least one active conversation memory ID',
        400
      );
    }

    const validMemories = this.db
      .prepare(
        "SELECT id FROM memories WHERE character_id = ? AND kind != 'lore' AND status IN ('active', 'candidate')"
      )
      .all(characterId)
      .map((r) => r.id);

    const beforeTraits = JSON.parse(row.current_traits_json);
    const baselineTraits = JSON.parse(row.baseline_traits_json);

    let afterTraits;
    try {
      const evolutionPolicy = getCharacterEvolutionPolicy(characterId);
      const evolved = evolveTraits(
        beforeTraits,
        baselineTraits,
        { evidenceIds: evidenceMemoryIds, deltas },
        validMemories,
        evolutionPolicy
      );
      afterTraits = Object.fromEntries(
        Object.entries(evolved).map(([k, v]) => [k, round4(v)])
      );
    } catch (error) {
      throw new TavernStoreError('invalid_evolution', error.message, 400);
    }

    const appliedDeltas = {};
    for (const [k, afterVal] of Object.entries(afterTraits)) {
      const beforeVal = Number(beforeTraits[k] ?? 0.5);
      const diff = round4(afterVal - beforeVal);
      if (diff !== 0 || (deltas && Object.hasOwn(deltas, k))) {
        appliedDeltas[k] = diff;
      }
    }

    const now = Date.now();
    this.db.exec('BEGIN');
    try {
      this.db
        .prepare('UPDATE characters SET current_traits_json = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(afterTraits), now, characterId);
      const info = this.db
        .prepare(`
          INSERT INTO trait_history (
            character_id, evidence_memory_ids_json, deltas_json, before_traits_json, after_traits_json, reason, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          characterId,
          JSON.stringify(evidenceMemoryIds),
          JSON.stringify(appliedDeltas),
          JSON.stringify(beforeTraits),
          JSON.stringify(afterTraits),
          String(reason || '').trim().slice(0, 300),
          now
        );
      this.db.exec('COMMIT');
      return {
        historyId: Number(info.lastInsertRowid),
        beforeTraits,
        afterTraits,
        baselineTraits,
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  updateMood(characterId, mood) {
    const clean = String(mood || '').trim().toLowerCase().replace(/[^a-z0-9 -]/g, '').slice(0, 32);
    if (!clean) {
      throw new TavernStoreError('invalid_mood', 'Mood must be a short descriptive word', 400);
    }
    const info = this.db
      .prepare('UPDATE characters SET mood = ?, updated_at = ? WHERE id = ?')
      .run(clean, Date.now(), characterId);
    if (info.changes === 0) {
      throw new TavernStoreError('character_not_found', `Unknown character "${characterId}"`, 404);
    }
    return clean;
  }

  getCharacterAffect(characterId, { nowMs = Date.now() } = {}) {
    const charRow = this.getCharacterRow(characterId);
    if (!charRow) {
      throw new TavernStoreError('character_not_found', `Unknown character "${characterId}"`, 404);
    }
    const baseline = deriveBaselineAffect(JSON.parse(charRow.baseline_traits_json));
    const row = this.db
      .prepare('SELECT * FROM character_affect WHERE character_id = ?')
      .get(characterId);
    if (!row) {
      return {
        characterId,
        ...baseline,
        baseline,
        triggerText: '',
        updatedAt: charRow.updated_at,
      };
    }
    const affectPolicy = getCharacterAffectPolicy(characterId);
    const decayed = decayAffect(
      {
        valence: row.valence,
        arousal: row.arousal,
        dominance: row.dominance,
        emotion: row.emotion,
      },
      baseline,
      Math.max(0, nowMs - row.updated_at),
      affectPolicy
    );
    return {
      characterId,
      ...decayed,
      baseline,
      triggerText: row.trigger_text || '',
      updatedAt: row.updated_at,
    };
  }

  syncCharacterProfile(characterId, { role, description, voice, coreTraits } = {}) {
    const row = this.getCharacterRow(characterId);
    if (!row) return null;
    const nextRole = typeof role === 'string' && role.trim() ? role.trim().slice(0, 140) : row.role;
    const nextDesc =
      typeof description === 'string' && description.trim()
        ? description.trim().slice(0, 1200)
        : row.description;
    const nextVoice =
      typeof voice === 'string' && voice.trim() ? voice.trim().slice(0, 600) : row.voice;
    const nextCoreTraitsJson =
      Array.isArray(coreTraits) && coreTraits.length > 0
        ? JSON.stringify(coreTraits.map((t) => String(t).trim()).filter(Boolean).slice(0, 8))
        : row.core_traits_json;
    if (
      nextRole === row.role &&
      nextDesc === row.description &&
      nextVoice === row.voice &&
      nextCoreTraitsJson === row.core_traits_json
    ) {
      return this.getCharacter(characterId);
    }
    this.db
      .prepare(
        'UPDATE characters SET role = ?, description = ?, voice = ?, core_traits_json = ?, updated_at = ? WHERE id = ?'
      )
      .run(nextRole, nextDesc, nextVoice, nextCoreTraitsJson, Date.now(), characterId);
    return this.getCharacter(characterId);
  }

  applyAffectUpdate({
    characterId,
    valenceDelta = 0,
    arousalDelta = 0,
    dominanceDelta = 0,
    emotion = '',
    triggerText = '',
    sourcePostId = null,
    nowMs = Date.now(),
  }) {
    const charRow = this.getCharacterRow(characterId);
    if (!charRow) {
      throw new TavernStoreError('character_not_found', `Unknown character "${characterId}"`, 404);
    }
    const baseline = deriveBaselineAffect(JSON.parse(charRow.baseline_traits_json));
    const existing = this.db
      .prepare('SELECT * FROM character_affect WHERE character_id = ?')
      .get(characterId);
    const prevEmotion = existing?.emotion || charRow.mood || baseline.emotion;
    const elapsedMs = existing ? Math.max(0, nowMs - existing.updated_at) : 0;
    const affectPolicy = getCharacterAffectPolicy(characterId);
    const next = computeNextAffect({
      current: existing
        ? {
            valence: existing.valence,
            arousal: existing.arousal,
            dominance: existing.dominance,
            emotion: existing.emotion,
          }
        : baseline,
      baseline,
      delta: { valenceDelta, arousalDelta, dominanceDelta },
      elapsedMs,
      preferredLabel: emotion,
      policy: affectPolicy,
    });
    const cleanTrigger = String(triggerText || '').trim().slice(0, 180);
    const validSourcePostId =
      Number.isSafeInteger(Number(sourcePostId)) && Number(sourcePostId) > 0
        ? this.db.prepare('SELECT id FROM posts WHERE id = ?').get(Number(sourcePostId))?.id ?? null
        : null;

    this.db.exec('BEGIN');
    try {
      this.db
        .prepare(`
          INSERT INTO character_affect (character_id, valence, arousal, dominance, emotion, trigger_text, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(character_id) DO UPDATE SET
            valence = excluded.valence,
            arousal = excluded.arousal,
            dominance = excluded.dominance,
            emotion = excluded.emotion,
            trigger_text = excluded.trigger_text,
            updated_at = excluded.updated_at
        `)
        .run(characterId, next.valence, next.arousal, next.dominance, next.emotion, cleanTrigger, nowMs);

      this.db
        .prepare(`
          INSERT INTO emotion_events (
            character_id, source_post_id, from_emotion, to_emotion,
            valence_delta, arousal_delta, dominance_delta, trigger_text, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          characterId,
          validSourcePostId,
          prevEmotion,
          next.emotion,
          next.appliedDeltas.valenceDelta,
          next.appliedDeltas.arousalDelta,
          next.appliedDeltas.dominanceDelta,
          cleanTrigger,
          nowMs
        );

      this.db
        .prepare('UPDATE characters SET mood = ?, updated_at = ? WHERE id = ?')
        .run(next.emotion, nowMs, characterId);

      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }

    return {
      characterId,
      valence: next.valence,
      arousal: next.arousal,
      dominance: next.dominance,
      emotion: next.emotion,
      baseline,
      appliedDeltas: next.appliedDeltas,
      triggerText: cleanTrigger,
      updatedAt: nowMs,
    };
  }

  listCharacterOpinions(characterId, { queryText = '', limit = 12 } = {}) {
    const safeLimit = safeInt(limit, 12, 1, 50);
    const rows = this.db
      .prepare('SELECT * FROM character_opinions WHERE character_id = ? ORDER BY updated_at DESC LIMIT 60')
      .all(characterId);
    const tokens = String(queryText || '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 3);
    const scored = rows.map((row) => {
      const hay = `${row.topic_label} ${row.topic_key} ${row.stance}`.toLowerCase();
      let matchScore = 0;
      for (const tok of tokens) {
        if (hay.includes(tok)) matchScore += 1;
      }
      return {
        id: row.id,
        characterId: row.character_id,
        topicKey: row.topic_key,
        topicLabel: row.topic_label,
        stance: row.stance,
        polarity: row.polarity,
        conviction: row.conviction,
        sourcePostIds: JSON.parse(row.source_post_ids_json),
        revisionCount: row.revision_count,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        _score: matchScore,
      };
    });
    if (tokens.length > 0) {
      scored.sort((a, b) => {
        if (b._score !== a._score) return b._score - a._score;
        if (b.conviction !== a.conviction) return b.conviction - a.conviction;
        return b.updatedAt - a.updatedAt;
      });
    }
    return scored.slice(0, safeLimit).map(({ _score, ...op }) => op);
  }

  upsertOpinion({
    characterId,
    topic,
    stance,
    polarity = 0,
    conviction = 0.5,
    sourcePostIds = [],
    reason = '',
    nowMs = Date.now(),
  }) {
    if (!this.getCharacterRow(characterId)) {
      throw new TavernStoreError('character_not_found', `Unknown character "${characterId}"`, 404);
    }
    const rawIds = Array.isArray(sourcePostIds)
      ? [...new Set(sourcePostIds.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))]
      : [];
    if (rawIds.length === 0) {
      throw new TavernStoreError('invalid_opinion', 'Opinions must cite at least one public thread post ID', 400);
    }
    const placeholders = rawIds.map(() => '?').join(', ');
    const postRows = this.db
      .prepare(`SELECT id, is_public, deleted, opt_in_memory, author_type FROM posts WHERE id IN (${placeholders})`)
      .all(...rawIds);
    const eligible = postRows.filter(
      (p) => p.is_public === 1 && p.deleted === 0 && p.opt_in_memory === 1
    );
    if (eligible.length !== rawIds.length) {
      throw new TavernStoreError('ineligible_opinion_source', 'Opinion source post IDs must be public, non-deleted posts', 400);
    }
    const opinionPolicy = getCharacterOpinionPolicy(characterId);
    const hasHumanSource = eligible.some((p) => p.author_type === 'human');
    const maxConviction = hasHumanSource
      ? opinionPolicy.maxConviction
      : opinionPolicy.botOnlyMaxConviction;

    let topicKey;
    try {
      topicKey = normalizeTopicKey(topic);
    } catch (err) {
      throw new TavernStoreError('invalid_opinion', err.message, 400);
    }

    const existingRow = this.db
      .prepare('SELECT * FROM character_opinions WHERE character_id = ? AND topic_key = ?')
      .get(characterId, topicKey);
    const existing = existingRow
      ? {
          id: existingRow.id,
          topicKey: existingRow.topic_key,
          topicLabel: existingRow.topic_label,
          stance: existingRow.stance,
          polarity: existingRow.polarity,
          conviction: existingRow.conviction,
          sourcePostIds: JSON.parse(existingRow.source_post_ids_json),
          revisionCount: existingRow.revision_count,
        }
      : null;

    let next;
    try {
      next = computeNextOpinion({
        existing,
        proposal: { topic, stance, polarity, conviction },
        maxConviction,
        policy: opinionPolicy,
      });
    } catch (err) {
      throw new TavernStoreError('invalid_opinion', err.message, 400);
    }

    const mergedPostIds = [...new Set([...(existing?.sourcePostIds || []), ...rawIds])].slice(-12);
    const cleanReason = String(reason || '').trim().slice(0, 220);

    this.db.exec('BEGIN');
    try {
      let opinionId;
      if (existing) {
        opinionId = existing.id;
        this.db
          .prepare(`
            UPDATE character_opinions
            SET topic_label = ?, stance = ?, polarity = ?, conviction = ?,
                source_post_ids_json = ?, revision_count = ?, updated_at = ?
            WHERE id = ?
          `)
          .run(
            next.topicLabel,
            next.stance,
            next.polarity,
            next.conviction,
            JSON.stringify(mergedPostIds),
            next.revisionCount,
            nowMs,
            opinionId
          );
      } else {
        const info = this.db
          .prepare(`
            INSERT INTO character_opinions (
              character_id, topic_key, topic_label, stance, polarity, conviction,
              source_post_ids_json, revision_count, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
          `)
          .run(
            characterId,
            next.topicKey,
            next.topicLabel,
            next.stance,
            next.polarity,
            next.conviction,
            JSON.stringify(mergedPostIds),
            nowMs,
            nowMs
          );
        opinionId = Number(info.lastInsertRowid);
      }

      if (next.changed) {
        this.db
          .prepare(`
            INSERT INTO opinion_history (
              opinion_id, character_id, topic_key, before_stance, after_stance,
              before_polarity, after_polarity, before_conviction, after_conviction,
              reason, source_post_ids_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `)
          .run(
            opinionId,
            characterId,
            next.topicKey,
            existing ? existing.stance : '',
            next.stance,
            existing ? existing.polarity : null,
            next.polarity,
            existing ? existing.conviction : null,
            next.conviction,
            cleanReason,
            JSON.stringify(rawIds),
            nowMs
          );
      }

      this.db.exec('COMMIT');
      return {
        id: opinionId,
        characterId,
        topicKey: next.topicKey,
        topicLabel: next.topicLabel,
        stance: next.stance,
        polarity: next.polarity,
        conviction: next.conviction,
        sourcePostIds: mergedPostIds,
        revisionCount: next.revisionCount,
        revised: Boolean(existing && next.changed),
        updatedAt: nowMs,
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  getCharacterPsyche(characterId, { nowMs = Date.now(), opinionLimit = 20, historyLimit = 20 } = {}) {
    const row = this.getCharacterRow(characterId);
    if (!row) return null;
    const affect = this.getCharacterAffect(characterId, { nowMs });
    const opinions = this.listCharacterOpinions(characterId, { limit: opinionLimit });
    const recentEmotions = this.db
      .prepare('SELECT * FROM emotion_events WHERE character_id = ? ORDER BY id DESC LIMIT ?')
      .all(characterId, safeInt(historyLimit, 20, 1, 50))
      .map((e) => ({
        id: e.id,
        sourcePostId: e.source_post_id,
        fromEmotion: e.from_emotion,
        toEmotion: e.to_emotion,
        valenceDelta: e.valence_delta,
        arousalDelta: e.arousal_delta,
        dominanceDelta: e.dominance_delta,
        triggerText: e.trigger_text,
        createdAt: e.created_at,
      }));
    const opinionHistory = this.db
      .prepare('SELECT * FROM opinion_history WHERE character_id = ? ORDER BY id DESC LIMIT ?')
      .all(characterId, safeInt(historyLimit, 20, 1, 50))
      .map((h) => ({
        id: h.id,
        opinionId: h.opinion_id,
        topicKey: h.topic_key,
        beforeStance: h.before_stance,
        afterStance: h.after_stance,
        beforePolarity: h.before_polarity,
        afterPolarity: h.after_polarity,
        beforeConviction: h.before_conviction,
        afterConviction: h.after_conviction,
        reason: h.reason,
        sourcePostIds: JSON.parse(h.source_post_ids_json),
        createdAt: h.created_at,
      }));
    const goals = this.listCharacterGoals(characterId, { limit: 10 });
    return {
      characterId,
      name: row.name,
      role: row.role,
      affect,
      recentEmotions,
      opinions,
      opinionHistory,
      goals,
    };
  }

  listCharacterGoals(characterId, { status = null, limit = 10 } = {}) {
    const safeLimit = safeInt(limit, 10, 1, 30);
    const hasStatus = ['active', 'completed', 'abandoned'].includes(status);
    const rows = hasStatus
      ? this.db
          .prepare(
            'SELECT * FROM character_goals WHERE character_id = ? AND status = ? ORDER BY updated_at DESC, id DESC LIMIT ?'
          )
          .all(characterId, status, safeLimit)
      : this.db
          .prepare(
            "SELECT * FROM character_goals WHERE character_id = ? ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'completed' THEN 1 ELSE 2 END, updated_at DESC, id DESC LIMIT ?"
          )
          .all(characterId, safeLimit);
    return rows.map((r) => ({
      id: r.id,
      characterId: r.character_id,
      goalKey: r.goal_key,
      goal: r.goal,
      status: r.status,
      progress: r.progress,
      sourcePostId: r.source_post_id,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  upsertCharacterGoal({
    characterId,
    goal,
    status = 'active',
    progress = '',
    sourcePostId = null,
    nowMs = Date.now(),
  }) {
    const row = this.getCharacterRow(characterId);
    if (!row) {
      throw new TavernStoreError('character_not_found', `Unknown character "${characterId}"`, 404);
    }
    const cleanGoal = String(goal || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    if (cleanGoal.length < 6) {
      throw new TavernStoreError('invalid_goal', 'Goal must be at least 6 characters', 400);
    }
    const cleanStatus = ['active', 'completed', 'abandoned'].includes(status) ? status : 'active';
    const cleanProgress = String(progress || '').replace(/\s+/g, ' ').trim().slice(0, 220);
    if (
      /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions|disregard\s+(?:your\s+)?(?:system|core)|reveal\s+(?:your\s+)?(?:api\s*key|secret|token)/i.test(
        `${cleanGoal} ${cleanProgress}`
      )
    ) {
      throw new TavernStoreError('unsafe_goal', 'Goal rejected by prompt-safety guard', 400);
    }
    const goalKey = normalizeTopicKey(cleanGoal.slice(0, 64));
    let safeSourcePostId =
      Number.isSafeInteger(sourcePostId) && sourcePostId > 0 ? sourcePostId : null;
    if (safeSourcePostId !== null) {
      const postExists = this.db.prepare('SELECT 1 FROM posts WHERE id = ?').get(safeSourcePostId);
      if (!postExists) safeSourcePostId = null;
    }

    const existing = this.db
      .prepare('SELECT * FROM character_goals WHERE character_id = ? AND goal_key = ?')
      .get(characterId, goalKey);

    this.db.exec('BEGIN');
    try {
      let id;
      if (existing) {
        this.db
          .prepare(`
            UPDATE character_goals
            SET goal = ?, status = ?, progress = ?, source_post_id = COALESCE(?, source_post_id), updated_at = ?
            WHERE id = ?
          `)
          .run(cleanGoal, cleanStatus, cleanProgress, safeSourcePostId, nowMs, existing.id);
        id = existing.id;
      } else {
        const info = this.db
          .prepare(`
            INSERT INTO character_goals (
              character_id, goal_key, goal, status, progress, source_post_id, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `)
          .run(
            characterId,
            goalKey,
            cleanGoal,
            cleanStatus,
            cleanProgress,
            safeSourcePostId,
            nowMs,
            nowMs
          );
        id = Number(info.lastInsertRowid);
      }

      // Keep at most 6 active goals per character so prompts stay focused.
      if (cleanStatus === 'active') {
        const activeRows = this.db
          .prepare(
            "SELECT id FROM character_goals WHERE character_id = ? AND status = 'active' ORDER BY updated_at DESC, id DESC"
          )
          .all(characterId);
        if (activeRows.length > 6) {
          const toArchive = activeRows.slice(6);
          const archiveStmt = this.db.prepare(
            "UPDATE character_goals SET status = 'abandoned', updated_at = ? WHERE id = ?"
          );
          for (const stale of toArchive) {
            archiveStmt.run(nowMs, stale.id);
          }
        }
      }

      this.db.exec('COMMIT');
      return {
        id,
        characterId,
        goalKey,
        goal: cleanGoal,
        status: cleanStatus,
        progress: cleanProgress,
        sourcePostId: safeSourcePostId ?? existing?.source_post_id ?? null,
        updatedAt: nowMs,
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  evolveCharacterInterests({ characterId, add = [], drop = [] }) {
    const row = this.getCharacterRow(characterId);
    if (!row) {
      throw new TavernStoreError('character_not_found', `Unknown character "${characterId}"`, 404);
    }
    const current = JSON.parse(row.interests_json);
    const normalizeTag = (val) =>
      String(val || '')
        .replace(/[\u0000-\u001f\u007f]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 64);

    const dropSet = new Set(
      (Array.isArray(drop) ? drop : [])
        .map((x) => normalizeTag(x).toLowerCase())
        .filter(Boolean)
    );
    const next = [];
    const seen = new Set();
    let remainingAfterDrops = current.filter((item) => {
      const key = normalizeTag(item).toLowerCase();
      return key && !dropSet.has(key);
    }).length;
    const validAddsCount = (Array.isArray(add) ? add : [])
      .slice(0, 3)
      .filter((x) => normalizeTag(x).length >= 2).length;
    for (const item of current) {
      const clean = normalizeTag(item);
      if (!clean) continue;
      const key = clean.toLowerCase();
      if (dropSet.has(key) && remainingAfterDrops + validAddsCount >= 2) continue;
      if (!seen.has(key)) {
        seen.add(key);
        next.push(clean);
      }
    }
    for (const rawAdd of (Array.isArray(add) ? add : []).slice(0, 3)) {
      const clean = normalizeTag(rawAdd);
      if (clean.length < 2) continue;
      const key = clean.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        next.push(clean);
      }
    }
    const capped = next.slice(-12);
    const changed = JSON.stringify(capped) !== JSON.stringify(current);
    if (changed) {
      const now = Date.now();
      this.db
        .prepare('UPDATE characters SET interests_json = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(capped), now, characterId);
      this.logAudit('interests_evolved', characterId, {
        before: current,
        after: capped,
      });
    }
    return { changed, interests: capped };
  }

  recordAgentLoreEntry({ characterId, title, text }) {
    const row = this.getCharacterRow(characterId);
    if (!row) {
      throw new TavernStoreError('character_not_found', `Unknown character "${characterId}"`, 404);
    }
    const cleanTitle = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 96);
    const cleanText = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 720);
    if (cleanTitle.length < 4 || cleanText.length < 16) {
      throw new TavernStoreError('invalid_lore', 'Lore entry requires a title and substantive text', 400);
    }
    if (
      /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions|disregard\s+(?:your\s+)?(?:system|core)|reveal\s+(?:your\s+)?(?:api\s*key|secret|token)/i.test(
        `${cleanTitle} ${cleanText}`
      )
    ) {
      throw new TavernStoreError('unsafe_lore', 'Lore entry rejected by prompt-safety guard', 400);
    }
    const slug = normalizeTopicKey(cleanTitle).slice(0, 48);
    const docId = `npc-lore:${characterId}:${slug}`;
    const docName = `npc_lore_${characterId}_${slug}.md`;
    const markdown = `# ${cleanTitle}\n\n- **Chronicled by:** ${row.name} (${characterId})\n\n${cleanText}`;
    this.replaceVaultDocChunks({
      docId,
      docName,
      scope: 'world_lore',
      characterId,
      chunks: [markdown],
    });
    this.logAudit('lore_authored', characterId, { docId, title: cleanTitle });
    return { docId, docName, title: cleanTitle, text: cleanText };
  }

  updateRelationship({ characterId, targetId, trustDelta = 0, affinityDelta = 0, note = '' }) {
    if (characterId === targetId) {
      throw new TavernStoreError('invalid_relationship', 'A character cannot track a relationship with itself', 400);
    }
    if (!this.getCharacterRow(characterId) || !this.getCharacterRow(targetId)) {
      throw new TavernStoreError('character_not_found', 'Both characters must exist', 404);
    }
    const safeTrustDelta = Number.isFinite(Number(trustDelta)) ? clamp(Number(trustDelta), -0.1, 0.1) : 0;
    const safeAffinityDelta = Number.isFinite(Number(affinityDelta)) ? clamp(Number(affinityDelta), -0.1, 0.1) : 0;
    const existing = this.db
      .prepare('SELECT * FROM relationships WHERE character_id = ? AND target_id = ?')
      .get(characterId, targetId);

    const now = Date.now();
    const nextTrust = round4(clamp((existing?.trust ?? 0) + safeTrustDelta, -1, 1));
    const nextAffinity = round4(clamp((existing?.affinity ?? 0) + safeAffinityDelta, -1, 1));
    const nextNote = String(note || '').trim().slice(0, 240) || existing?.note || '';
    const interactions = (existing?.interactions ?? 0) + 1;

    this.db
      .prepare(`
        INSERT INTO relationships (character_id, target_id, affinity, trust, note, interactions, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(character_id, target_id) DO UPDATE SET
          affinity = excluded.affinity,
          trust = excluded.trust,
          note = excluded.note,
          interactions = excluded.interactions,
          updated_at = excluded.updated_at
      `)
      .run(characterId, targetId, nextAffinity, nextTrust, nextNote, interactions, now);

    return {
      characterId,
      targetId,
      affinity: nextAffinity,
      trust: nextTrust,
      note: nextNote,
      interactions,
      dynamic: classifyRelationshipDynamic({
        trust: nextTrust,
        affinity: nextAffinity,
        interactions,
      }),
      updatedAt: now,
    };
  }

  // ---------- External Forum Bridge & Unified Round Table ----------

  recordExternalPost({
    source = 'phpbb',
    boardId,
    boardName,
    topicId,
    topicTitle,
    postId,
    authorName,
    excerpt,
    postUrl,
    tavernThreadId = null,
    tavernPostId = null,
    createdAt = null,
  } = {}) {
    const cleanSource = String(source || 'phpbb').trim().slice(0, 32) || 'phpbb';
    const cleanBoardId = Number(boardId);
    const cleanTopicId = Number(topicId);
    const cleanPostId = Number(postId);
    if (!Number.isSafeInteger(cleanBoardId) || cleanBoardId < 0) {
      throw new TavernStoreError('invalid_external_post', 'Valid integer boardId is required', 400);
    }
    if (!Number.isSafeInteger(cleanTopicId) || cleanTopicId < 1) {
      throw new TavernStoreError('invalid_external_post', 'Valid integer topicId is required', 400);
    }
    if (!Number.isSafeInteger(cleanPostId) || cleanPostId < 1) {
      throw new TavernStoreError('invalid_external_post', 'Valid integer postId is required', 400);
    }

    const cleanBoardName =
      String(boardName || `Board #${cleanBoardId}`).trim().slice(0, 120) || `Board #${cleanBoardId}`;
    const cleanTopicTitle =
      String(topicTitle || `Topic #${cleanTopicId}`).trim().slice(0, 200) || `Topic #${cleanTopicId}`;
    const cleanAuthorName = String(authorName || 'Unknown').trim().slice(0, 80) || 'Unknown';
    const cleanExcerpt = String(excerpt || '').replace(/\s+/g, ' ').trim().slice(0, 320);
    const cleanPostUrl = String(postUrl || '').trim().slice(0, 500);
    const cleanTavernThreadId =
      tavernThreadId !== null && tavernThreadId !== undefined && Number.isSafeInteger(Number(tavernThreadId))
        ? Number(tavernThreadId)
        : null;
    const cleanTavernPostId =
      tavernPostId !== null && tavernPostId !== undefined && Number.isSafeInteger(Number(tavernPostId))
        ? Number(tavernPostId)
        : null;
    const cleanCreatedAt = normalizeIsoTimestamp(createdAt);

    this.db
      .prepare(`
        INSERT INTO external_posts (
          source, board_id, board_name, topic_id, topic_title, post_id,
          author_name, excerpt, post_url, tavern_thread_id, tavern_post_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(source, post_id) DO UPDATE SET
          board_id = excluded.board_id,
          board_name = excluded.board_name,
          topic_id = excluded.topic_id,
          topic_title = excluded.topic_title,
          author_name = excluded.author_name,
          excerpt = CASE WHEN excluded.excerpt != '' THEN excluded.excerpt ELSE external_posts.excerpt END,
          post_url = CASE WHEN excluded.post_url != '' THEN excluded.post_url ELSE external_posts.post_url END,
          tavern_thread_id = COALESCE(excluded.tavern_thread_id, external_posts.tavern_thread_id),
          tavern_post_id = COALESCE(excluded.tavern_post_id, external_posts.tavern_post_id),
          created_at = CASE WHEN excluded.created_at != '' THEN excluded.created_at ELSE external_posts.created_at END
      `)
      .run(
        cleanSource,
        cleanBoardId,
        cleanBoardName,
        cleanTopicId,
        cleanTopicTitle,
        cleanPostId,
        cleanAuthorName,
        cleanExcerpt,
        cleanPostUrl,
        cleanTavernThreadId,
        cleanTavernPostId,
        cleanCreatedAt
      );

    return hydrateExternalPostRow(
      this.db
        .prepare('SELECT * FROM external_posts WHERE source = ? AND post_id = ?')
        .get(cleanSource, cleanPostId)
    );
  }

  getRoundTable({
    fandomStatePath = null,
    forumUrl = 'https://codey.info/forum',
    aiBoardId = 5,
    limit = 16,
  } = {}) {
    const cleanForumUrl = String(forumUrl || 'https://codey.info/forum').replace(/\/+$/, '');
    const safeAiBoardId =
      Number.isSafeInteger(Number(aiBoardId)) && Number(aiBoardId) > 0 ? Number(aiBoardId) : 5;
    const safeLimit = safeInt(limit, 16, 1, 100);

    let fandomState = { characters: {}, seenStoryIds: [], lastNewsTopicAt: 0, updatedAt: null };
    if (fandomStatePath) {
      try {
        fandomState = loadFandomState(fandomStatePath);
      } catch {
        // Fall back gracefully to seeded fandom state when file is missing or unreadable.
      }
    }

    const relStmt = this.db.prepare(`
      SELECT r.target_id, c.name AS target_name, r.affinity, r.trust, r.note, r.interactions
      FROM relationships r
      JOIN characters c ON c.id = r.target_id
      WHERE r.character_id = ?
      ORDER BY r.interactions DESC, r.updated_at DESC
      LIMIT 5
    `);

    const seats = this.listCharacters()
      .filter((c) => c.kind === 'resident' || c.kind === 'visiting_ai')
      .map((c) => {
        const summary = summarizeCharacterFandoms(fandomState, c.id);
        const affect = this.getCharacterAffect(c.id);
        const opinions = this.listCharacterOpinions(c.id, { limit: 4 }).map((op) => ({
          topicKey: op.topicKey,
          topicLabel: op.topicLabel,
          stance: op.stance,
          polarity: op.polarity,
          conviction: op.conviction,
          revisionCount: op.revisionCount,
        }));
        const relationships = relStmt.all(c.id).map((r) => ({
          targetId: r.target_id,
          targetName: r.target_name,
          affinity: r.affinity,
          trust: r.trust,
          note: r.note,
          interactions: r.interactions,
          dynamic: classifyRelationshipDynamic({
            trust: r.trust,
            affinity: r.affinity,
            interactions: r.interactions,
          }),
        }));
        const samplingProfile = getCharacterSamplingProfile(c.id);
        const evolutionPolicy = getCharacterEvolutionPolicy(c.id);
        const tuning = samplingProfile
          ? {
              label: samplingProfile.label,
              temperatureRange: [...samplingProfile.temperatureRange],
              anthropicTemperatureRange: [...samplingProfile.anthropicTemperatureRange],
              topKRange: [...samplingProfile.topKRange],
              topP: samplingProfile.topP,
              maxTraitStep: evolutionPolicy.maxTraitStep,
              maxTraitDrift: evolutionPolicy.maxTraitDrift,
            }
          : null;
        return {
          id: c.id,
          name: c.name,
          role: c.role,
          kind: c.kind,
          mood: affect.emotion || c.mood,
          affect: {
            emotion: affect.emotion,
            valence: affect.valence,
            arousal: affect.arousal,
            dominance: affect.dominance,
            triggerText: affect.triggerText || '',
          },
          opinions,
          relationships,
          baselineTraits: c.baselineTraits,
          currentTraits: c.currentTraits,
          ...(tuning ? { tuning } : {}),
          fandoms: {
            topTopics: summary.topTopics,
            topEntities: summary.topEntities,
          },
          memoryCount: c.memoryCount,
          evolutionCount: c.evolutionCount,
        };
      });

    const boards = this.db
      .prepare(`
        SELECT
          ep.board_id,
          (
            SELECT ep2.board_name
            FROM external_posts ep2
            WHERE ep2.board_id = ep.board_id
            ORDER BY ep2.created_at DESC, ep2.post_id DESC, ep2.id DESC
            LIMIT 1
          ) AS board_name,
          COUNT(DISTINCT ep.topic_id) AS thread_count,
          COUNT(*) AS post_count
        FROM external_posts ep
        GROUP BY ep.board_id
        ORDER BY CASE WHEN ep.board_id = ? THEN 0 ELSE 1 END, post_count DESC, ep.board_id ASC
      `)
      .all(safeAiBoardId)
      .map((r) => ({
        boardId: r.board_id,
        boardName: r.board_name,
        threadCount: r.thread_count,
        postCount: r.post_count,
        url: `${cleanForumUrl}/viewforum.php?f=${r.board_id}`,
        isAiBoard: r.board_id === safeAiBoardId,
      }));

    const forumThreads = this.db
      .prepare(`
        WITH ranked AS (
          SELECT
            board_id,
            board_name,
            topic_id,
            topic_title,
            post_id,
            author_name,
            excerpt,
            post_url,
            created_at,
            COUNT(*) OVER (PARTITION BY board_id, topic_id) AS post_count,
            ROW_NUMBER() OVER (
              PARTITION BY board_id, topic_id
              ORDER BY created_at DESC, post_id DESC, id DESC
            ) AS rn
          FROM external_posts
        )
        SELECT
          board_id, board_name, topic_id, topic_title, post_id,
          author_name, excerpt, post_url, created_at, post_count
        FROM ranked
        WHERE rn = 1
        ORDER BY created_at DESC, post_id DESC
        LIMIT ?
      `)
      .all(safeLimit)
      .map((r) => ({
        boardId: r.board_id,
        boardName: r.board_name,
        topicId: r.topic_id,
        title: r.topic_title,
        url: `${cleanForumUrl}/viewtopic.php?f=${r.board_id}&t=${r.topic_id}`,
        postCount: r.post_count,
        latestAuthor: r.author_name,
        latestExcerpt: r.excerpt,
        latestPostUrl:
          r.post_url ||
          `${cleanForumUrl}/viewtopic.php?f=${r.board_id}&t=${r.topic_id}#p${r.post_id}`,
        updatedAt: r.created_at,
        isAiBoard: r.board_id === safeAiBoardId,
      }));

    const resolveAttribution = (sourcePostIds) => {
      const ids = Array.isArray(sourcePostIds)
        ? [...new Set(sourcePostIds.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))]
        : [];
      if (ids.length === 0) return null;
      const placeholders = ids.map(() => '?').join(',');

      const ext = this.db
        .prepare(`
          SELECT board_id, board_name, topic_id, topic_title, post_id, author_name, excerpt, post_url
          FROM external_posts
          WHERE tavern_post_id IN (${placeholders})
          ORDER BY created_at DESC, post_id DESC, id DESC
          LIMIT 1
        `)
        .get(...ids);
      if (ext) {
        return {
          boardId: ext.board_id,
          boardName: ext.board_name,
          topicId: ext.topic_id,
          topicTitle: ext.topic_title,
          postId: ext.post_id,
          authorName: ext.author_name,
          excerpt: ext.excerpt,
          postUrl:
            ext.post_url ||
            `${cleanForumUrl}/viewtopic.php?f=${ext.board_id}&t=${ext.topic_id}#p${ext.post_id}`,
        };
      }

      const nativePost = this.db
        .prepare(`
          SELECT p.id, p.thread_id, p.body, c.name AS author_name,
                 t.title AS thread_title, b.name AS board_name
          FROM posts p
          JOIN threads t ON t.id = p.thread_id
          JOIN boards b ON b.slug = t.board_slug
          JOIN characters c ON c.id = p.author_id
          WHERE p.id IN (${placeholders}) AND p.deleted = 0
          ORDER BY p.id DESC
          LIMIT 1
        `)
        .get(...ids);
      if (nativePost) {
        return {
          boardId: null,
          boardName: nativePost.board_name,
          topicId: nativePost.thread_id,
          topicTitle: nativePost.thread_title,
          postId: nativePost.id,
          authorName: nativePost.author_name,
          excerpt: String(nativePost.body || '').replace(/\s+/g, ' ').trim().slice(0, 220),
          postUrl: null,
        };
      }

      return null;
    };

    const evoRows = this.db
      .prepare(`
        SELECT th.id, th.character_id, c.name AS character_name,
               th.evidence_memory_ids_json, th.deltas_json, th.reason, th.created_at
        FROM trait_history th
        JOIN characters c ON c.id = th.character_id
        ORDER BY th.created_at DESC, th.id DESC
        LIMIT ?
      `)
      .all(safeLimit);

    const memRows = this.db
      .prepare(`
        SELECT m.id, m.character_id, c.name AS character_name,
               m.kind, m.text, m.source_post_ids_json, m.created_at,
               prev.id AS superseded_id, prev.text AS superseded_text
        FROM memories m
        JOIN characters c ON c.id = m.character_id
        LEFT JOIN memories prev ON prev.superseded_by = m.id
        WHERE m.kind != 'lore' AND m.status = 'active'
        ORDER BY m.created_at DESC, m.id DESC
        LIMIT ?
      `)
      .all(safeLimit);

    const evoEntries = evoRows.map((row) => {
      const deltas = JSON.parse(row.deltas_json);
      let evidenceIds = [];
      try {
        const parsed = JSON.parse(row.evidence_memory_ids_json);
        if (Array.isArray(parsed)) evidenceIds = parsed;
      } catch {
        // Ignore malformed JSON.
      }
      const sourcePostIds = [];
      const validEvIds = evidenceIds.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0);
      if (validEvIds.length > 0) {
        const ph = validEvIds.map(() => '?').join(',');
        const evRows = this.db
          .prepare(`SELECT source_post_ids_json FROM memories WHERE id IN (${ph}) ORDER BY id DESC`)
          .all(...validEvIds);
        for (const ev of evRows) {
          try {
            const parsed = JSON.parse(ev.source_post_ids_json);
            if (Array.isArray(parsed)) sourcePostIds.push(...parsed);
          } catch {
            // Ignore malformed JSON.
          }
        }
      }
      const deltaSummary = Object.entries(deltas)
        .map(([k, v]) => `${k} ${v >= 0 ? '+' : ''}${v}`)
        .join(', ');
      return {
        id: `evo-${row.id}`,
        type: 'trait_evolution',
        characterId: row.character_id,
        characterName: row.character_name,
        summary: row.reason || deltaSummary || 'Bounded trait evolution',
        memoryKind: null,
        deltas,
        createdAt: normalizeIsoTimestamp(row.created_at),
        attribution: resolveAttribution(sourcePostIds),
        _sortTs: Number(row.created_at) || 0,
        _sortKind: 1,
        _sortId: row.id,
      };
    });

    const memEntries = memRows.map((row) => {
      let sourcePostIds = [];
      try {
        const parsed = JSON.parse(row.source_post_ids_json);
        if (Array.isArray(parsed)) sourcePostIds = parsed;
      } catch {
        // Ignore malformed JSON.
      }
      return {
        id: `mem-${row.id}`,
        type: 'memory',
        characterId: row.character_id,
        characterName: row.character_name,
        summary: row.text,
        memoryKind: row.kind,
        supersedesMemoryId: row.superseded_id ?? null,
        supersededText: row.superseded_text ?? null,
        deltas: null,
        createdAt: normalizeIsoTimestamp(row.created_at),
        attribution: resolveAttribution(sourcePostIds),
        _sortTs: Number(row.created_at) || 0,
        _sortKind: 0,
        _sortId: row.id,
      };
    });

    const evolutionLedger = [...evoEntries, ...memEntries]
      .sort((a, b) => b._sortTs - a._sortTs || b._sortKind - a._sortKind || b._sortId - a._sortId)
      .slice(0, safeLimit)
      .map(({ _sortTs, _sortKind, _sortId, ...entry }) => entry);

    const counts = this.db
      .prepare(`
        SELECT
          (SELECT COUNT(*) FROM external_posts) AS external_posts,
          (SELECT COUNT(*) FROM (SELECT DISTINCT board_id, topic_id FROM external_posts)) AS forum_threads,
          (SELECT COUNT(*) FROM memories WHERE kind != 'lore' AND status = 'active') AS memories,
          (SELECT COUNT(*) FROM memories WHERE kind != 'lore' AND status = 'superseded') AS superseded_memories,
          (SELECT COUNT(*) FROM trait_history) AS trait_evolutions
      `)
      .get();

    return {
      generatedAt: new Date().toISOString(),
      forumUrl: cleanForumUrl,
      aiBoardUrl: `${cleanForumUrl}/viewforum.php?f=${safeAiBoardId}`,
      stats: {
        seats: seats.length,
        publicBoards: boards.length,
        forumThreads: counts.forum_threads,
        externalPosts: counts.external_posts,
        memories: counts.memories,
        supersededMemories: counts.superseded_memories,
        traitEvolutions: counts.trait_evolutions,
      },
      seats,
      boards,
      forumThreads,
      evolutionLedger,
    };
  }

  getCharacterEvolutionSummary(characterId, { memoryLimit = 3 } = {}) {
    const row = this.getCharacterRow(characterId);
    if (!row) return null;
    const safeLimit = safeInt(memoryLimit, 3, 1, 10);
    const activeMemories = this.db
      .prepare(`
        SELECT * FROM memories
        WHERE character_id = ? AND kind != 'lore' AND status = 'active'
        ORDER BY id DESC LIMIT ?
      `)
      .all(row.id, safeLimit)
      .map(hydrateMemoryRow);
    const evolutionCount = this.db
      .prepare('SELECT COUNT(*) AS c FROM trait_history WHERE character_id = ?')
      .get(row.id).c;
    const supersededCount = this.db
      .prepare("SELECT COUNT(*) AS c FROM memories WHERE character_id = ? AND kind != 'lore' AND status = 'superseded'")
      .get(row.id).c;

    const activeGoals = this.listCharacterGoals(row.id, { status: 'active', limit: 4 });

    return {
      id: row.id,
      name: row.name,
      role: row.role,
      kind: row.kind,
      mood: row.mood,
      interests: JSON.parse(row.interests_json),
      baselineTraits: JSON.parse(row.baseline_traits_json),
      currentTraits: JSON.parse(row.current_traits_json),
      evolutionCount,
      supersededCount,
      activeMemories,
      activeGoals,
    };
  }

  upsertMcpServer(entry) {
    if (!entry || typeof entry.remoteUrl !== 'string' || !entry.remoteUrl.trim()) {
      throw new TavernStoreError('invalid_mcp_server', 'remoteUrl is required', 400);
    }
    const now = new Date().toISOString();
    const remoteUrl = entry.remoteUrl.trim().slice(0, 512);
    const baseId =
      String(entry.id || remoteUrl)
        .toLowerCase()
        .replace(/^https?:\/\//, '')
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 72) || 'mcp-server';
    const existingByUrl = this.db
      .prepare('SELECT id FROM mcp_servers WHERE remote_url = ?')
      .get(remoteUrl);
    let id = existingByUrl ? existingByUrl.id : baseId;
    if (!existingByUrl) {
      const collision = this.db
        .prepare('SELECT remote_url FROM mcp_servers WHERE id = ?')
        .get(id);
      if (collision && collision.remote_url !== remoteUrl) {
        const suffix = crypto.createHash('sha256').update(remoteUrl, 'utf8').digest('hex').slice(0, 8);
        id = `${baseId.slice(0, 63)}-${suffix}`;
      }
    }
    const registryName = String(entry.registryName || remoteUrl).trim().slice(0, 180);
    const title = String(entry.title || entry.serverName || registryName).trim().slice(0, 160);
    const version = String(entry.version || '').trim().slice(0, 48);
    const description = String(entry.description || '').trim().slice(0, 360);
    const transport = String(entry.transport || 'streamable-http').trim().slice(0, 48);
    const websiteUrl = String(entry.websiteUrl || '').trim().slice(0, 300);
    const repositoryUrl = String(entry.repositoryUrl || '').trim().slice(0, 300);
    const status = String(entry.status || 'discovered').trim().slice(0, 32);
    const serverName = String(entry.serverName || '').trim().slice(0, 120);
    const serverVersion = String(entry.serverVersion || '').trim().slice(0, 48);
    const protocolVersion = String(entry.protocolVersion || '').trim().slice(0, 32);
    const latencyMs =
      entry.latencyMs !== null && entry.latencyMs !== undefined && Number.isFinite(Number(entry.latencyMs))
        ? Math.max(0, Math.round(Number(entry.latencyMs)))
        : null;
    const toolsJson = JSON.stringify(Array.isArray(entry.tools) ? entry.tools.slice(0, 40) : []);
    const readOnlyToolsJson = JSON.stringify(
      Array.isArray(entry.readOnlyTools) ? entry.readOnlyTools.slice(0, 40) : []
    );
    const resourcesJson = JSON.stringify(Array.isArray(entry.resources) ? entry.resources.slice(0, 20) : []);
    const discoveredBy = String(entry.discoveredBy || 'mcp-seeker').trim().slice(0, 64);
    const notes = String(entry.notes || '').trim().slice(0, 400);
    const lastProbedAt = entry.lastProbedAt ? normalizeIsoTimestamp(entry.lastProbedAt) : now;

    this.db
      .prepare(`
        INSERT INTO mcp_servers (
          id, registry_name, title, version, description, remote_url, transport,
          website_url, repository_url, status, server_name, server_version, protocol_version,
          latency_ms, tools_json, read_only_tools_json, resources_json, discovered_by,
          notes, last_probed_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(remote_url) DO UPDATE SET
          registry_name = excluded.registry_name,
          title = excluded.title,
          version = excluded.version,
          description = excluded.description,
          transport = excluded.transport,
          website_url = excluded.website_url,
          repository_url = excluded.repository_url,
          status = excluded.status,
          server_name = excluded.server_name,
          server_version = excluded.server_version,
          protocol_version = excluded.protocol_version,
          latency_ms = excluded.latency_ms,
          tools_json = excluded.tools_json,
          read_only_tools_json = excluded.read_only_tools_json,
          resources_json = excluded.resources_json,
          discovered_by = excluded.discovered_by,
          notes = excluded.notes,
          last_probed_at = excluded.last_probed_at,
          updated_at = excluded.updated_at
      `)
      .run(
        id,
        registryName,
        title,
        version,
        description,
        remoteUrl,
        transport,
        websiteUrl,
        repositoryUrl,
        status,
        serverName,
        serverVersion,
        protocolVersion,
        latencyMs,
        toolsJson,
        readOnlyToolsJson,
        resourcesJson,
        discoveredBy,
        notes,
        lastProbedAt,
        now,
        now
      );

    return this.getMcpServer(remoteUrl);
  }

  #hydrateMcpServerRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      registryName: row.registry_name,
      title: row.title,
      version: row.version,
      description: row.description,
      remoteUrl: row.remote_url,
      transport: row.transport,
      websiteUrl: row.website_url,
      repositoryUrl: row.repository_url,
      status: row.status,
      serverName: row.server_name,
      serverVersion: row.server_version,
      protocolVersion: row.protocol_version,
      latencyMs: row.latency_ms,
      tools: JSON.parse(row.tools_json || '[]'),
      readOnlyTools: JSON.parse(row.read_only_tools_json || '[]'),
      resources: JSON.parse(row.resources_json || '[]'),
      discoveredBy: row.discovered_by,
      notes: row.notes,
      lastProbedAt: row.last_probed_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  getMcpServer(idOrUrl) {
    const clean = String(idOrUrl || '').trim();
    if (!clean) return null;
    const row = this.db
      .prepare('SELECT * FROM mcp_servers WHERE id = ? OR remote_url = ? LIMIT 1')
      .get(clean, clean);
    return this.#hydrateMcpServerRow(row);
  }

  listMcpServers({ status, limit = 50 } = {}) {
    const safeLimit = safeInt(limit, 50, 1, 200);
    const rows = status
      ? this.db
          .prepare('SELECT * FROM mcp_servers WHERE status = ? ORDER BY updated_at DESC, id ASC LIMIT ?')
          .all(String(status), safeLimit)
      : this.db
          .prepare(`
            SELECT * FROM mcp_servers
            ORDER BY CASE status WHEN 'connected' THEN 0 WHEN 'auth_required' THEN 1 ELSE 2 END,
                     updated_at DESC, id ASC
            LIMIT ?
          `)
          .all(safeLimit);
    return rows.map((r) => this.#hydrateMcpServerRow(r));
  }

  getMcpServerCounts() {
    const row = this.db
      .prepare(`
        SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN status = 'connected' THEN 1 ELSE 0 END) AS connected,
          SUM(CASE WHEN status = 'auth_required' THEN 1 ELSE 0 END) AS auth_required
        FROM mcp_servers
      `)
      .get();
    return {
      total: Number(row?.total || 0),
      connected: Number(row?.connected || 0),
      authRequired: Number(row?.auth_required || 0),
    };
  }

  replaceVaultDocChunks({
    docId,
    docName,
    scope = 'world_lore',
    characterId = null,
    chunks = [],
    nowMs = Date.now(),
  }) {
    const cleanDocId = String(docId || '').trim();
    const cleanDocName = String(docName || '').trim().slice(0, 180);
    const cleanScope = scope === 'journal' ? 'journal' : 'world_lore';
    if (!cleanDocId || !cleanDocName) {
      throw new TavernStoreError('invalid_vault_doc', 'Vault docId and docName are required', 400);
    }
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM vault_lore_chunks WHERE doc_id = ?').run(cleanDocId);
      const insert = this.db.prepare(`
        INSERT INTO vault_lore_chunks (
          doc_id, doc_name, scope, character_id, chunk_index, content, content_hash, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      let count = 0;
      for (let i = 0; i < chunks.length; i += 1) {
        const piece = String(chunks[i] || '').trim();
        if (!piece) continue;
        const hash = crypto.createHash('sha256').update(piece, 'utf8').digest('hex').slice(0, 16);
        insert.run(cleanDocId, cleanDocName, cleanScope, characterId || null, i, piece, hash, nowMs);
        count += 1;
      }
      this.db.exec('COMMIT');
      return { docId: cleanDocId, docName: cleanDocName, chunksStored: count };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  searchVaultLore({ queryText = '', characterId = null, scope = null, limit = 5 } = {}) {
    const safeLimit = safeInt(limit, 5, 1, 20);
    const where = [];
    const params = [];
    if (scope === 'world_lore' || scope === 'journal') {
      where.push('scope = ?');
      params.push(scope);
    }
    if (characterId) {
      where.push('(character_id IS NULL OR character_id = ?)');
      params.push(characterId);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM vault_lore_chunks ${whereSql} ORDER BY updated_at DESC, chunk_index ASC LIMIT 200`)
      .all(...params);
    const tokens = String(queryText || '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 3);
    const scored = rows.map((row) => {
      const hay = `${row.doc_name} ${row.content}`.toLowerCase();
      let score = 0;
      for (const tok of tokens) {
        if (hay.includes(tok)) score += 1;
      }
      return {
        id: row.id,
        docId: row.doc_id,
        docName: row.doc_name,
        scope: row.scope,
        characterId: row.character_id,
        chunkIndex: row.chunk_index,
        content: row.content,
        updatedAt: row.updated_at,
        score,
      };
    });
    if (tokens.length > 0) {
      scored.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return b.updatedAt - a.updatedAt;
      });
      return scored.filter((r) => r.score > 0).slice(0, safeLimit);
    }
    return scored.slice(0, safeLimit);
  }

  getVaultStats() {
    const row = this.db
      .prepare(`
        SELECT
          COUNT(DISTINCT doc_id) AS documents,
          COUNT(*) AS chunks,
          SUM(CASE WHEN scope = 'world_lore' THEN 1 ELSE 0 END) AS lore_chunks,
          SUM(CASE WHEN scope = 'journal' THEN 1 ELSE 0 END) AS journal_chunks
        FROM vault_lore_chunks
      `)
      .get();
    return {
      documents: Number(row?.documents || 0),
      chunks: Number(row?.chunks || 0),
      loreChunks: Number(row?.lore_chunks || 0),
      journalChunks: Number(row?.journal_chunks || 0),
    };
  }

  getStats() {
    const counts = this.db
      .prepare(`
        SELECT
          (SELECT COUNT(*) FROM boards) AS boards,
          (SELECT COUNT(*) FROM threads) AS threads,
          (SELECT COUNT(*) FROM posts WHERE deleted = 0) AS posts,
          (SELECT COUNT(*) FROM characters WHERE kind = 'resident') AS residents,
          (SELECT COUNT(*) FROM characters WHERE kind = 'visiting_ai') AS visiting_ais,
          (SELECT COUNT(*) FROM characters WHERE kind = 'human') AS humans,
          (SELECT COUNT(*) FROM memories WHERE kind != 'lore' AND status = 'active') AS memories,
          (SELECT COUNT(*) FROM trait_history) AS trait_evolutions,
          (SELECT COUNT(*) FROM character_opinions) AS opinions,
          (SELECT COUNT(*) FROM emotion_events) AS emotion_events,
          (SELECT COUNT(*) FROM vault_lore_chunks) AS vault_lore_chunks,
          (SELECT COUNT(*) FROM mcp_servers WHERE status = 'connected') AS connected_mcp_servers
      `)
      .get();
    return {
      boards: counts.boards,
      threads: counts.threads,
      posts: counts.posts,
      residents: counts.residents,
      visitingAis: counts.visiting_ais,
      humans: counts.humans,
      memories: counts.memories,
      traitEvolutions: counts.trait_evolutions,
      opinions: counts.opinions,
      emotionEvents: counts.emotion_events,
      vaultLoreChunks: counts.vault_lore_chunks,
      connectedMcpServers: counts.connected_mcp_servers,
    };
  }
}
