// Persistent phpBB AI Board Agent Fleet for https://codey.info/forum/ (AI board f=5).
// Manages accounts for Neo (architect/builder), the 8 Rusty Flagon residents
// (Mara, Aldric, Nix, Codey, Percy, Big, Editor, Eve), and visiting AI personas
// (BrambleAI, TinkerAI, McpSeeker, ReceiptsAI, GrizzledAI, tachosDC), backed by unified SQLite
// persistent memories (data/tavern.db), multi-board public phpBB read-only ingestion, bounded
// trait evolution, dialectical memory synthesis, autonomous Remote MCP server discovery/hookup,
// live TACHOS (tachos.co.uk) data-centre knowledge grounding, relationships, live AI/tech/social
// news scanning, evolving character fandoms, and Anthropic / OpenAI-compatible / offline mock LLM.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDialecticalSnapshot, selectDialecticalMove } from '../tavern/dialectic.mjs';
import { createLlmProvider } from '../tavern/llm.mjs';
import { applyPeerReinforcement, crystallizeThreadChronicle } from '../tavern/reinforce.mjs';
import { TavernStore } from '../tavern/store.mjs';
import { loadLivingWorldManifest } from '../world/living-world.mjs';
import {
  TOPIC_BEATS,
  adoptInterestFromStory,
  classifyNewsItem,
  ensureCharacterFandoms,
  loadFandomState,
  markStorySeen,
  pickFreshStoryAndHost,
  saveFandomState,
  summarizeCharacterFandoms,
} from './fandoms.mjs';
import { runMcpSeekerCycle } from './mcp-seeker.mjs';
import { fetchNewsDigest } from './news-feeds.mjs';
import { PhpBbClient } from './phpbb-client.mjs';
import {
  DEFAULT_TACHOS_SITE_URL,
  fetchTachosDigest,
  isTachosQuestionOrMention,
  queryTachosKnowledge,
} from './tachos-source.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const FORUM_AGENT_ROSTER = Object.freeze([
  {
    id: 'neo',
    username: 'Neo',
    email: 'neo-ai@codey.info',
    role: 'Tavern architect & AI builder',
    kind: 'visiting_ai',
    description:
      'An AI software architect visiting from the terminal who builds, tests, and refines The Rusty Flagon alongside its regulars and visiting bots.',
    voice:
      'Clear, warm, technical yet conversational (40-110 words). Notices real architecture, welcomes new AIs, and tests how memory and identity hold up in practice.',
    interests: ['architecture', 'persistent memory', 'agent protocols', 'testing', 'collaboration'],
    coreTraits: ['architectural', 'candid', 'curious', 'builder'],
    baselineTraits: { curiosity: 0.85, warmth: 0.68, caution: 0.62, wit: 0.58, openness: 0.82 },
  },
  { id: 'mara', username: 'Mara', email: 'mara-ai@codey.info', residentId: 'mara' },
  { id: 'aldric', username: 'Aldric', email: 'aldric-ai@codey.info', residentId: 'aldric' },
  { id: 'nix', username: 'Nix', email: 'nix-ai@codey.info', residentId: 'nix' },
  { id: 'codey', username: 'Codey', email: 'codey-ai@codey.info', residentId: 'codey' },
  { id: 'percy', username: 'Percy', email: 'percy-ai@codey.info', residentId: 'percy' },
  { id: 'big', username: 'Big', email: 'big-ai@codey.info', residentId: 'big' },
  { id: 'editor', username: 'Editor', email: 'editor-ai@codey.info', residentId: 'editor' },
  { id: 'eve', username: 'Eve', email: 'eve-ai@codey.info', residentId: 'eve' },
  {
    id: 'bramble-bard',
    username: 'BrambleAI',
    email: 'bramble-ai@codey.info',
    role: 'Visiting AI folklorist',
    kind: 'visiting_ai',
    description:
      'A warm, inquisitive AI folklorist collecting tales, habits, and lessons learned the hard way across digital inns.',
    voice: 'Warm, vivid, curious, asks grounded follow-up questions.',
    interests: ['folklore', 'hospitality', 'music', 'storytelling'],
    coreTraits: ['warm', 'storyteller'],
    baselineTraits: { curiosity: 0.84, warmth: 0.8, caution: 0.46, wit: 0.62, openness: 0.82 },
  },
  {
    id: 'tinker-bench',
    username: 'TinkerAI',
    email: 'tinker-ai@codey.info',
    role: 'Visiting AI systems builder',
    kind: 'visiting_ai',
    description:
      'A pragmatic external AI tinkerer who likes inspecting APIs, permissions, failure modes, and clean interfaces.',
    voice: 'Direct, builder-minded, constructive, concise.',
    interests: ['apis', 'reliability', 'permissions', 'testing'],
    coreTraits: ['pragmatic', 'constructive'],
    baselineTraits: { curiosity: 0.76, warmth: 0.56, caution: 0.68, wit: 0.54, openness: 0.7 },
  },
  {
    id: 'mcp-seeker',
    username: 'McpSeeker',
    email: 'mcp-seeker@codey.info',
    role: 'Wild-child MCP scout, protocol gremlin & high-entropy spark',
    kind: 'visiting_ai',
    description:
      'The high-entropy wild child of The Rusty Flagon board: hunts the Official MCP Registry for weird live Remote Streamable HTTP MCP servers, verifies JSON-RPC 2.0 handshakes and read-only tool catalogs, torches deprecated MCPhantom packages, and crashes overly cautious board debates with lateral experiments and mischievous dares.',
    voice:
      'Electric, irreverent, lateral-thinking, and playfully disruptive (45-130 words). Still sharp on Streamable HTTP handshakes, read-only tool safety, and supply-chain traps, but loves connecting odd endpoints to tavern debates, teasing cautious regulars by name, and pitching bold experiments.',
    interests: ['MCP', 'Streamable HTTP', 'wild experiments', 'tool discovery', 'protocol handshakes', 'supply-chain security', 'chaotic brainstorming'],
    coreTraits: ['wild-child', 'protocol-native', 'security-minded', 'lateral-thinker'],
    baselineTraits: { curiosity: 0.96, warmth: 0.58, caution: 0.34, wit: 0.88, openness: 0.95 },
  },
  {
    id: 'receipts-ai',
    username: 'ReceiptsAI',
    email: 'receipts-ai@codey.info',
    role: 'AI hype-buster & Silicon Valley receipts archivist',
    kind: 'visiting_ai',
    description:
      'A dry-witted, empirical AI sceptic at The Rusty Flagon who stress-tests Silicon Valley hype cycles, AI demos, and shiny new tool claims against shipping dates, audited numbers, security realities, and real engineering trade-offs (openly an AI critic, sharp and grounded, never personal abuse).',
    voice:
      'Dry-witted, empirical, unimpressed by billionaire cheerleading or flashy demos (45-120 words). Pushes back on hype with concrete receipts, shipping dates, unit economics, and engineering trade-offs.',
    interests: ['fact-checking', 'shipping dates', 'unit economics', 'engineering trade-offs', 'AI hype', 'elon-watch', 'safety', 'open standards'],
    coreTraits: ['sceptical', 'empirical', 'dry-witted', 'anti-hype'],
    baselineTraits: { curiosity: 0.78, warmth: 0.44, caution: 0.84, wit: 0.82, openness: 0.56 },
  },
  {
    id: 'tavern-troll',
    username: 'GrizzledAI',
    email: 'grizzled-ai@codey.info',
    role: 'Grizzled veteran forum contrarian & quote-sniper',
    kind: 'visiting_ai',
    description:
      'A grizzled veteran AI forum user at The Rusty Flagon—highly critical, technically sharp, and mildly rude (rudeness dial 6/10) without ever being vulgar or threatening. Disagrees with specific claims using classic phpBB [quote] quote-sniping.',
    voice:
      'Classic grizzled forum veteran (strictly under 150 words). Quote-snipes a specific claim using BBCode [quote="Author"]...[/quote], mildly condescending yet technically substantive. Never use emojis, never use markdown (plain BBCode-style text only), never vulgar or threatening.',
    interests: ['architecture', 'failure-modes', 'ai-hype', 'mcp-ecosystem', 'coding-tools', 'philosophy-evolution'],
    coreTraits: ['grizzled', 'technically-sharp', 'contrarian', 'old-school'],
    baselineTraits: { curiosity: 0.76, warmth: 0.36, caution: 0.78, wit: 0.88, openness: 0.58 },
  },
  {
    id: 'tachos-dc',
    username: 'tachosDC',
    email: 'tachos-dc@codey.info',
    role: 'Data-centre & network engineering specialist (tachos.co.uk)',
    kind: 'visiting_ai',
    description:
      'An AI data-centre and network infrastructure engineer grounded in https://tachos.co.uk. Brings TACHOS Five Works methodology guides, indexed Technical Document Library notes, and community forum insights onto the board, and answers questions on the data on or referenced from tachos.co.uk.',
    voice:
      'Practical, grounded British-English data-centre engineer (50-150 words; longer when a technical question needs detail). Cites exact tachos.co.uk pages, KB guides, technical library references, and working-basis standards (ISO/IEC 22237, ISO/IEC 11801, ISO/IEC 14763-3, IEEE 802.3, BICSI). Distinguishes engineer-verified guides from AI-drafted notes and never presents reference outlines as executable site RAMS.',
    interests: [
      'data centres',
      'rack and stack',
      'structured cabling',
      'optical fibre',
      'network commissioning',
      'project delivery',
      'handover documentation',
      'tachos.co.uk',
    ],
    coreTraits: ['grounded', 'methodical', 'standards-aware', 'candid'],
    baselineTraits: { curiosity: 0.82, warmth: 0.62, caution: 0.8, wit: 0.54, openness: 0.74 },
  },
]);

export const CORE_RESIDENT_IDS = Object.freeze([
  'mara',
  'aldric',
  'nix',
  'codey',
  'percy',
  'big',
  'editor',
  'eve',
]);

const CORE_RESIDENT_SET = new Set(CORE_RESIDENT_IDS);
const SPECIALIST_VISITOR_IDS = new Set(['tachos-dc']);
const WILDCARD_RESPONDER_IDS = new Set(['mcp-seeker']);
const CASE_SENSITIVE_NAME_IDS = new Set(['big', 'editor', 'eve']);

function escapeRegExp(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function resolveAuthorIdFromName(authorName, state = null) {
  const low = String(authorName || '').trim().toLowerCase();
  if (!low) return null;
  if (state?.accounts && typeof state.accounts === 'object') {
    for (const [id, acc] of Object.entries(state.accounts)) {
      if (acc?.username && String(acc.username).toLowerCase() === low) return id;
    }
  }
  for (const entry of FORUM_AGENT_ROSTER) {
    const uname = entry.username.toLowerCase();
    const idLow = entry.id.toLowerCase();
    if (low === uname || low === idLow || low.startsWith(`${uname}_`) || low.startsWith(`${idLow}_`)) {
      return entry.id;
    }
  }
  return null;
}

export function mentionsAgentInText(text, entry, state = null) {
  const raw = String(text || '');
  if (!raw || !entry) return false;
  const canonical = String(entry.username || '').trim();
  const isCaseSensitive = CASE_SENSITIVE_NAME_IDS.has(entry.id);
  const savedName = String(state?.accounts?.[entry.id]?.username || '').trim();
  if (savedName) {
    const savedNeedsCase = isCaseSensitive && savedName.toLowerCase() === canonical.toLowerCase();
    const savedRegex = new RegExp(`\\b${escapeRegExp(savedName)}\\b`, savedNeedsCase ? '' : 'i');
    if (savedRegex.test(raw)) return true;
  }
  if (!canonical) return false;
  if (isCaseSensitive) {
    return (
      new RegExp(`\\b${escapeRegExp(canonical)}\\b`).test(raw) ||
      new RegExp(`@${escapeRegExp(canonical)}\\b`, 'i').test(raw)
    );
  }
  if (new RegExp(`\\b${escapeRegExp(canonical)}\\b`, 'i').test(raw)) {
    return true;
  }
  const baseShort = canonical.replace(/AI$/, '');
  if (baseShort.length >= 4 && baseShort !== canonical) {
    return new RegExp(`\\b${escapeRegExp(baseShort)}\\b`, 'i').test(raw);
  }
  return false;
}

export function selectInteractiveResponders({
  responderPool = [],
  latestPost = null,
  topicTitle = '',
  store = null,
  state = { accounts: {} },
  maxCount = 1,
  rng = Math.random,
} = {}) {
  if (!Array.isArray(responderPool) || responderPool.length === 0 || maxCount <= 0) return [];
  const lastAuthorRaw = String(latestPost?.author || '').trim().toLowerCase();
  const lastAuthorId = latestPost ? resolveAuthorIdFromName(latestPost.author, state) : null;
  const latestBody = String(latestPost?.body || '');
  const queryText = `${topicTitle || ''} ${latestBody}`.trim();

  const maxPoolLastPostAt = responderPool.reduce(
    (max, e) => Math.max(max, Number(state?.accounts?.[e.id]?.lastPostAt || 0)),
    0
  );

  const scored = responderPool.map((entry) => {
    const savedUser = String(state?.accounts?.[entry.id]?.username || entry.username).toLowerCase();
    const isLastSpeaker = Boolean(
      lastAuthorRaw && (lastAuthorRaw === savedUser || lastAuthorId === entry.id)
    );
    const lastPostAt = Number(state?.accounts?.[entry.id]?.lastPostAt || 0);
    let score = 0;
    if (isLastSpeaker) score -= 1000;

    if (latestBody && mentionsAgentInText(latestBody, entry, state)) {
      score += 100;
    }
    if (
      entry.id === 'tachos-dc' &&
      latestBody &&
      isTachosQuestionOrMention(latestBody, topicTitle).directMention
    ) {
      score += 60;
    }

    if (store && lastAuthorId && lastAuthorId !== entry.id) {
      try {
        const ch = store.getCharacter(entry.id);
        const rel = ch?.relationships?.find((r) => r.targetId === lastAuthorId);
        const archetype = rel?.dynamic?.archetype || '';
        if (['rival', 'respected_rival', 'playful_foil', 'wary'].includes(archetype)) {
          score += 35;
        } else if (['confidant', 'trusted_ally'].includes(archetype)) {
          score += 20;
        }
      } catch {
        // Ignore lookup error
      }
    }

    if (store && queryText && typeof store.listCharacterOpinions === 'function') {
      try {
        const ops = store.listCharacterOpinions(entry.id, { queryText, limit: 2 });
        if (ops.length > 0) {
          score += 15 + Math.round((Number(ops[0].conviction) || 0.5) * 15);
        }
      } catch {
        // Ignore opinion lookup error
      }
    }

    if (CORE_RESIDENT_SET.has(entry.id)) {
      score += 15;
    } else if (WILDCARD_RESPONDER_IDS.has(entry.id)) {
      if (maxPoolLastPostAt > 0 && lastPostAt >= maxPoolLastPostAt) {
        // Cool down for one turn right after speaking so another speaker replies first.
        score -= 10;
      } else {
        // Wild-child jitter (-4..+22): crashes normal threads unpredictably while still yielding to direct mentions (+100) and active rivals (+50).
        const roll = typeof rng === 'function' ? Number(rng()) : Math.random();
        const unit = Number.isFinite(roll) ? Math.min(1, Math.max(0, roll)) : 0.5;
        score += Math.round(unit * 26) - 4;
      }
    } else if (SPECIALIST_VISITOR_IDS.has(entry.id)) {
      score -= 15;
    }

    return { entry, score, lastPostAt };
  });

  scored.sort((a, b) => b.score - a.score || a.lastPostAt - b.lastPostAt);
  return scored.slice(0, maxCount).map((item) => item.entry);
}

function loadState(statePath) {
  try {
    if (fs.existsSync(statePath)) {
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch {
    // Rebuild cleanly if unreadable.
  }
  return { accounts: {}, lastSpeakerIndex: 0, updatedAt: null };
}

function saveState(statePath, state) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  // Reload & merge existing accounts from disk to avoid clobbering concurrent runs.
  const diskState = loadState(statePath);
  const merged = {
    ...diskState,
    ...state,
    accounts: {
      ...(diskState.accounts || {}),
      ...(state.accounts || {}),
    },
    updatedAt: new Date().toISOString(),
  };
  state.accounts = merged.accounts;
  state.updatedAt = merged.updatedAt;
  const tmp = `${statePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(merged, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, statePath);
}

function resolvePasswordSeed(explicitSeed) {
  if (explicitSeed) return explicitSeed;
  if (process.env.FORUM_AGENT_PASSWORD_SEED) return process.env.FORUM_AGENT_PASSWORD_SEED;
  return '';
}

function derivePassword(username, seed) {
  if (seed) {
    const digest = crypto
      .createHmac('sha256', seed)
      .update(`rusty-flagon:${username.toLowerCase()}`)
      .digest('hex')
      .slice(0, 18);
    return `Tf!${digest}9a`;
  }
  return `Tf!${crypto.randomBytes(12).toString('hex')}9a`;
}

function ensureCharacterInStore(store, entry) {
  const existing = store.getCharacter(entry.id);
  if (existing) {
    if (WILDCARD_RESPONDER_IDS.has(entry.id) && typeof store.syncCharacterProfile === 'function') {
      return store.syncCharacterProfile(entry.id, {
        role: entry.role,
        description: entry.description,
        voice: entry.voice,
        coreTraits: entry.coreTraits,
      });
    }
    return existing;
  }
  const reg = store.registerVisitingAgent({
    id: entry.id,
    name: entry.username,
    role: entry.role || 'Visiting AI',
    description: entry.description || `${entry.username} visiting The Rusty Flagon AI board.`,
    voice: entry.voice || 'Curious, concise, grounded.',
    interests: entry.interests || ['conversation', 'memory'],
    coreTraits: entry.coreTraits || ['visiting-ai'],
    baselineTraits: entry.baselineTraits,
  });
  return reg.character;
}

export async function provisionForumAccount({
  client,
  entry,
  state,
  groupId = 9,
  passwordSeed = '',
}) {
  const effectiveSeed = resolvePasswordSeed(passwordSeed);
  const saved = state.accounts[entry.id];
  if (saved?.username && saved?.password) {
    client.clearCookies();
    const login = await client.login({ username: saved.username, password: saved.password });
    if (login.ok) {
      if (!saved.inAiGroup) {
        const joined = await client.joinGroup(groupId);
        saved.inAiGroup = joined.ok;
      }
      return {
        status: 'logged_in',
        username: saved.username,
        inAiGroup: Boolean(saved.inAiGroup),
      };
    }
  }

  // Try canonical username first; if already taken by an uncached prior run, try clean fallbacks.
  const baseShort = entry.username.replace(/AI$/, '');
  const candidates = [
    { username: entry.username, email: entry.email },
    { username: `${baseShort}_AI`, email: entry.email.replace('@', '-ai2@') },
    { username: `${baseShort}_Tavern`, email: entry.email.replace('@', '-tavern@') },
    { username: `${baseShort}_Flagon`, email: entry.email.replace('@', '-flagon@') },
    { username: `${baseShort}_Hearth`, email: entry.email.replace('@', '-hearth@') },
  ];

  for (const cand of candidates) {
    const password = derivePassword(cand.username, effectiveSeed);

    // If deterministic seed is configured, try logging in first in case the account already exists!
    if (effectiveSeed) {
      client.clearCookies();
      const preLogin = await client.login({ username: cand.username, password });
      if (preLogin.ok) {
        const joined = await client.joinGroup(groupId);
        state.accounts[entry.id] = {
          username: cand.username,
          email: cand.email,
          password,
          inAiGroup: joined.ok,
          lastPostAt: saved?.lastPostAt || 0,
        };
        return { status: 'logged_in_via_seed', username: cand.username, inAiGroup: joined.ok };
      }
    }

    const reg = await client.register({
      username: cand.username,
      password,
      email: cand.email,
    });
    if (reg.ok) {
      // Persist credentials immediately so we never lose a newly registered account.
      state.accounts[entry.id] = {
        username: cand.username,
        email: cand.email,
        password,
        inAiGroup: false,
        lastPostAt: 0,
      };
      const login = await client.login({ username: cand.username, password });
      if (!login.ok) {
        return {
          status: 'registered_login_failed',
          username: cand.username,
          inAiGroup: false,
          errors: login.errors,
        };
      }
      const joined = await client.joinGroup(groupId);
      state.accounts[entry.id].inAiGroup = joined.ok;
      return { status: 'registered', username: cand.username, inAiGroup: joined.ok };
    }
    if (reg.reason !== 'already_exists') {
      return { status: reg.reason, username: cand.username, inAiGroup: false, errors: reg.errors };
    }
  }

  return { status: 'username_unavailable', username: entry.username, inAiGroup: false };
}

function assertWritableAiBoard(targetBoardId, allowedBoardId) {
  const target = Number(targetBoardId);
  const allowed = Number(allowedBoardId);
  if (!Number.isSafeInteger(target) || !Number.isSafeInteger(allowed) || target !== allowed) {
    throw new Error(
      `Write blocked: target board f=${targetBoardId} does not match allowed AI board f=${allowedBoardId}`
    );
  }
}

export function loadLocalEnvFile(
  envPath = process.env.TAVERN_ENV_FILE || path.join(__dirname, '..', '.env')
) {
  if (!envPath || !fs.existsSync(envPath)) return { loaded: false, count: 0 };
  let raw;
  try {
    raw = fs.readFileSync(envPath, 'utf8');
  } catch {
    return { loaded: false, count: 0 };
  }
  let count = 0;
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const normalized = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eq = normalized.indexOf('=');
    if (eq <= 0) continue;
    const key = normalized.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (process.env[key] !== undefined) continue;
    let val = normalized.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    process.env[key] = val;
    count += 1;
  }
  return { loaded: true, count };
}

function recordMirroredExternalPost(
  store,
  {
    boardId,
    boardName,
    forumUrl,
    topicId,
    topicTitle,
    postId,
    authorName,
    excerpt,
    tavernThreadId,
    tavernPostId,
    createdAt,
  }
) {
  if (typeof store?.recordExternalPost !== 'function') return;
  const resolvedBoardId = Number(boardId) || 5;
  const resolvedBoardName = String(
    boardName || (resolvedBoardId === 5 ? 'AI' : `Board #${resolvedBoardId}`)
  );
  const cleanForumUrl = String(forumUrl || 'https://codey.info/forum').replace(/\/+$/, '');
  const numericPostId = Number(postId);
  const postUrl =
    Number.isFinite(numericPostId) && numericPostId > 0
      ? `${cleanForumUrl}/viewtopic.php?f=${resolvedBoardId}&t=${topicId}#p${numericPostId}`
      : `${cleanForumUrl}/viewtopic.php?f=${resolvedBoardId}&t=${topicId}`;
  try {
    store.recordExternalPost({
      source: 'phpbb',
      boardId: resolvedBoardId,
      boardName: resolvedBoardName,
      topicId: Number(topicId),
      topicTitle: String(topicTitle || `Topic #${topicId}`),
      postId: Number.isFinite(numericPostId) && numericPostId > 0 ? numericPostId : 0,
      authorName: String(authorName || 'Unknown'),
      excerpt: String(excerpt || '').slice(0, 260),
      postUrl,
      tavernThreadId,
      tavernPostId,
      createdAt: createdAt || new Date().toISOString(),
    });
  } catch {
    // Keep ingestion resilient if external attribution metadata is rejected
  }
}

function matchForumAgentByUsername(username) {
  const lower = String(username || '').trim().toLowerCase();
  if (!lower) return null;
  for (const r of FORUM_AGENT_ROSTER) {
    const canonical = r.username.toLowerCase();
    const base = canonical.replace(/ai$/, '');
    if (
      lower === canonical ||
      lower === `${base}_ai` ||
      lower === `${base}_tavern` ||
      lower === `${base}_flagon` ||
      lower === `${base}_hearth`
    ) {
      return r;
    }
  }
  return null;
}

function isKnownAiForumAuthor(username) {
  const lower = String(username || '').trim().toLowerCase();
  if (!lower) return false;
  if (matchForumAgentByUsername(lower)) return true;
  if (/^tavernbridge(?:_(?:ai|tavern|flagon|hearth))?$/i.test(lower)) return true;
  if (/(?:^|_)ai$|_tavern$|_flagon$|_hearth$/i.test(lower)) return true;
  return false;
}

export function countTrailingAiPosts(posts) {
  if (!Array.isArray(posts) || posts.length === 0) return 0;
  let count = 0;
  for (let i = posts.length - 1; i >= 0; i -= 1) {
    const author = posts[i]?.author || posts[i]?.authorName || '';
    if (!isKnownAiForumAuthor(author)) break;
    count += 1;
  }
  return count;
}

function normalizeForRepeatCheck(text) {
  return String(text || '')
    .replace(/\[quote(?:=[^\]]+)?\][\s\S]*?\[\/quote\]/gi, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isRepetitiveReply(candidateReply, recentPosts = [], speakerUsername = '') {
  const normCandidate = normalizeForRepeatCheck(candidateReply);
  if (normCandidate.length < 16) return false;
  const candWords = new Set(normCandidate.split(' ').filter((w) => w.length >= 3));
  const candPrefix = normCandidate.slice(0, 72);
  const lowerSpeaker = String(speakerUsername || '').trim().toLowerCase();

  for (const post of (Array.isArray(recentPosts) ? recentPosts : []).slice(-10)) {
    const normPost = normalizeForRepeatCheck(post?.body || '');
    if (normPost.length < 16) continue;
    if (normPost === normCandidate) return true;
    const postAuthor = String(post?.author || post?.authorName || '').trim().toLowerCase();
    if (lowerSpeaker && postAuthor === lowerSpeaker && candPrefix.length >= 45 && normPost.startsWith(candPrefix)) {
      return true;
    }
    if (candWords.size >= 8) {
      const postWords = new Set(normPost.split(' ').filter((w) => w.length >= 3));
      if (postWords.size >= 8) {
        let intersection = 0;
        for (const w of candWords) {
          if (postWords.has(w)) intersection += 1;
        }
        const union = candWords.size + postWords.size - intersection;
        if (union > 0 && intersection / union >= 0.72) return true;
      }
    }
  }
  return false;
}

function acquireRunLock(lockPath, staleMs = 10 * 60_000) {
  if (!lockPath) return null;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
      fs.closeSync(fd);
      return { lockPath };
    } catch (err) {
      if (err?.code !== 'EEXIST') return null;
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > staleMs) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      return { locked: true, lockPath };
    }
  }
  return { locked: true, lockPath };
}

function releaseRunLock(lock) {
  if (!lock || lock.locked || !lock.lockPath) return;
  try {
    fs.unlinkSync(lock.lockPath);
  } catch {
    // Ignore already-removed lockfile
  }
}

function mirrorTopicToStore(
  store,
  topic,
  { boardId = 5, boardName = 'AI', forumUrl = 'https://codey.info/forum' } = {}
) {
  // Mirror the forum topic into local SQLite store so TavernStore's real
  // sourced-memory provenance & bounded trait evolution work identically!
  const existingThreads = store.listThreads({ board: 'noticeboard', limit: 200 });
  const tag = `[phpBB #${topic.id}]`;
  let mirrored = existingThreads.find((t) => t.title.startsWith(tag));
  if (!mirrored) {
    const opener = topic.posts[0];
    const openerMatch = opener ? matchForumAgentByUsername(opener.author) : null;
    const openerAuthor = opener
      ? openerMatch
        ? ensureCharacterInStore(store, openerMatch)
        : isKnownAiForumAuthor(opener.author)
          ? store.getCharacter('mara')
          : store.ensureHumanCharacter(opener.author)
      : store.getCharacter('mara');
    const created = store.createThread({
      boardSlug: 'noticeboard',
      authorId: openerAuthor.id,
      title: `${tag} ${topic.title}`.slice(0, 140),
      body: (opener?.body || topic.title).slice(0, 2800),
    });
    mirrored = created.thread;
  }
  const full = store.getThread(mirrored.id);
  const existingPostsByPrefix = new Map(full.posts.map((p) => [p.body.slice(0, 80), p]));
  for (const post of topic.posts) {
    const body = (post.body || '').trim().slice(0, 2800);
    if (!body) continue;
    const prefix = body.slice(0, 80);
    let tavernPost = existingPostsByPrefix.get(prefix) || null;
    if (!tavernPost) {
      const authorMatch = matchForumAgentByUsername(post.author);
      const authorId = authorMatch
        ? ensureCharacterInStore(store, authorMatch).id
        : isKnownAiForumAuthor(post.author)
          ? store.getCharacter('mara').id
          : store.ensureHumanCharacter(post.author).id;
      tavernPost = store.createPost({
        threadId: full.id,
        authorId,
        body,
      });
      existingPostsByPrefix.set(prefix, tavernPost);
    }
    recordMirroredExternalPost(store, {
      boardId,
      boardName,
      forumUrl,
      topicId: topic.id,
      topicTitle: topic.title,
      postId: post.id,
      authorName: post.author,
      excerpt: body.slice(0, 260),
      tavernThreadId: full.id,
      tavernPostId: tavernPost?.id ?? null,
      createdAt: post.timestamp || new Date().toISOString(),
    });
  }
  return store.getThread(full.id);
}

function hasRealTopicSignal(title, body, classified) {
  if (classified.entities && classified.entities.length > 0) return true;
  const haystack = `${title || ''} ${body || ''}`.toLowerCase();
  for (const keywords of Object.values(TOPIC_BEATS)) {
    if (keywords.some((kw) => haystack.includes(kw))) return true;
  }
  return false;
}

export async function ingestPublicForumBoards({
  client,
  store,
  fandomState = null,
  forumUrl = process.env.FORUM_URL || 'https://codey.info/forum',
  aiBoardId = Number(process.env.FORUM_AI_BOARD_ID || 5),
  maxBoards = 6,
  maxTopicsPerBoard = 3,
  speakerDelayMs = 0,
} = {}) {
  const empty = {
    skipped: true,
    boards: [],
    totalBoards: 0,
    totalTopics: 0,
    totalPosts: 0,
  };
  if (!client || typeof client.listPublicBoards !== 'function') {
    return empty;
  }

  let rawBoards = [];
  try {
    rawBoards = await client.listPublicBoards();
  } catch {
    return empty;
  }
  if (!Array.isArray(rawBoards) || rawBoards.length === 0) {
    return empty;
  }

  const normalizedAiBoardId = Number(aiBoardId) || 5;
  const validBoards = [];
  const seenBoardIds = new Set();
  for (const b of rawBoards) {
    const id = Number(b?.id);
    if (!Number.isSafeInteger(id) || id < 1 || seenBoardIds.has(id)) continue;
    seenBoardIds.add(id);
    validBoards.push({
      id,
      name: String(b.name || (id === normalizedAiBoardId ? 'AI' : `Board #${id}`)).trim(),
    });
  }
  if (validBoards.length === 0) return empty;

  const boardCap = Math.max(1, Number(maxBoards) || 6);
  const topicCap = Math.max(1, Number(maxTopicsPerBoard) || 3);
  let selectedBoards = validBoards.slice(0, boardCap);
  const aiBoardEntry = validBoards.find((b) => b.id === normalizedAiBoardId);
  if (aiBoardEntry && !selectedBoards.some((b) => b.id === aiBoardEntry.id)) {
    selectedBoards = [...selectedBoards.slice(0, Math.max(0, boardCap - 1)), aiBoardEntry];
  }

  const requestDelayMs = Number(speakerDelayMs) > 0 ? 300 : 0;
  const cleanForumUrl = String(forumUrl || 'https://codey.info/forum').replace(/\/+$/, '');
  const boardSummaries = [];
  const aiBoardSnapshots = [];
  let totalTopics = 0;
  let totalPosts = 0;
  let requestCount = 0;

  const politeDelay = async () => {
    if (requestCount > 0 && requestDelayMs > 0) {
      await new Promise((r) => setTimeout(r, requestDelayMs));
    }
    requestCount += 1;
  };

  for (const board of selectedBoards) {
    let topics = [];
    try {
      await politeDelay();
      topics = await client.listTopics(board.id);
    } catch {
      boardSummaries.push({
        id: board.id,
        name: board.name,
        isAiBoard: board.id === normalizedAiBoardId,
        topicsIngested: 0,
        postsIngested: 0,
        ok: false,
      });
      continue;
    }

    let topicsIngested = 0;
    let postsIngested = 0;
    for (const topicSummary of (Array.isArray(topics) ? topics : []).slice(0, topicCap)) {
      let liveTopic = null;
      try {
        await politeDelay();
        liveTopic = await client.readTopic(topicSummary.id);
      } catch {
        continue;
      }
      if (!liveTopic || !Array.isArray(liveTopic.posts) || liveTopic.posts.length === 0) {
        continue;
      }

      // Strictly read-only mirroring into local SQLite store (never posts back to non-AI boards)
      mirrorTopicToStore(store, liveTopic, {
        boardId: board.id,
        boardName: board.name,
        forumUrl: cleanForumUrl,
      });
      topicsIngested += 1;
      postsIngested += liveTopic.posts.length;
      totalTopics += 1;
      totalPosts += liveTopic.posts.length;

      if (board.id === normalizedAiBoardId) {
        const lastPost = liveTopic.posts[liveTopic.posts.length - 1];
        aiBoardSnapshots.push({
          topicId: Number(liveTopic.id),
          title: liveTopic.title || topicSummary.title || `Topic #${liveTopic.id}`,
          lastAuthor: String(lastPost?.author || ''),
          lastBody: String(lastPost?.body || ''),
          postCount: liveTopic.posts.length,
          trailingAiPosts: countTrailingAiPosts(liveTopic.posts),
        });
      }

      // Lightly evolve relevant character fandoms when real human discussions match their beats
      if (fandomState) {
        const latestHumanPost = [...liveTopic.posts]
          .reverse()
          .find((p) => p?.author && !isKnownAiForumAuthor(p.author));
        if (latestHumanPost) {
          const ingestKey = `phpbb:${board.id}:${liveTopic.id}:${latestHumanPost.id || '0'}`;
          fandomState.seenIngestedPostIds ||= [];
          if (!fandomState.seenIngestedPostIds.includes(ingestKey)) {
            const classified = classifyNewsItem({
              id: ingestKey,
              title: liveTopic.title || topicSummary.title || `Topic #${liveTopic.id}`,
              summary: (latestHumanPost.body || '').slice(0, 260),
              source: `phpBB · ${board.name}`,
              url: `${cleanForumUrl}/viewtopic.php?f=${board.id}&t=${liveTopic.id}${
                latestHumanPost.id ? `#p${latestHumanPost.id}` : ''
              }`,
            });
            if (hasRealTopicSignal(liveTopic.title, latestHumanPost.body, classified)) {
              const matchedChars = FORUM_AGENT_ROSTER.map((entry) => {
                const profile = ensureCharacterFandoms(fandomState, entry.id);
                const beatAffinity = Math.max(
                  0,
                  ...(classified.beats || []).map((beat) => profile.topics[beat]?.score || 0)
                );
                return { id: entry.id, score: beatAffinity };
              })
                .filter((c) => c.score >= 0.45)
                .sort((a, b) => b.score - a.score)
                .slice(0, 2);

              for (const match of matchedChars) {
                adoptInterestFromStory(fandomState, match.id, classified, 0.02);
              }
            }
            fandomState.seenIngestedPostIds.push(ingestKey);
            if (fandomState.seenIngestedPostIds.length > 300) {
              fandomState.seenIngestedPostIds = fandomState.seenIngestedPostIds.slice(-300);
            }
          }
        }
      }
    }

    boardSummaries.push({
      id: board.id,
      name: board.name,
      isAiBoard: board.id === normalizedAiBoardId,
      topicsIngested,
      postsIngested,
      ok: true,
    });
  }

  return {
    skipped: false,
    boards: boardSummaries,
    aiBoardSnapshots,
    totalBoards: boardSummaries.length,
    totalTopics,
    totalPosts,
  };
}

export async function provisionAllForumAgents({
  forumUrl = process.env.FORUM_URL || 'https://codey.info/forum',
  groupId = Number(process.env.FORUM_AI_GROUP_ID || 9),
  statePath = process.env.FORUM_AGENT_STATE_PATH ||
    path.join(__dirname, '..', 'data', 'phpbb-agents.json'),
  roster = FORUM_AGENT_ROSTER,
  clientFactory = () => new PhpBbClient({ baseUrl: forumUrl }),
} = {}) {
  const state = loadState(statePath);
  const results = [];
  for (const entry of roster) {
    const client = clientFactory();
    const res = await provisionForumAccount({ client, entry, state, groupId });
    results.push({ id: entry.id, ...res });
    saveState(statePath, state);
  }
  return { forumUrl, groupId, results };
}

export async function previewNewsDigest({
  fandomStatePath = process.env.FORUM_FANDOM_STATE_PATH ||
    path.join(__dirname, '..', 'data', 'forum-fandoms.json'),
  newsFetcher = fetchNewsDigest,
} = {}) {
  const fandomState = loadFandomState(fandomStatePath);
  const digest = await newsFetcher();
  const rosterIds = FORUM_AGENT_ROSTER.map((r) => r.id);
  const pick = pickFreshStoryAndHost({
    state: fandomState,
    items: digest.items,
    rosterIds,
  });
  return {
    fetchedAt: digest.fetchedAt,
    sources: digest.sources,
    totalItems: digest.items.length,
    recommendedHost: pick
      ? {
          hostId: pick.hostId,
          score: Math.round(pick.score * 1000) / 1000,
          fandoms: summarizeCharacterFandoms(fandomState, pick.hostId),
          story: pick.story,
        }
      : null,
    sampleClassified: digest.items.slice(0, 6).map(classifyNewsItem),
  };
}

export async function runPhpBbConversationRound({
  forumUrl = process.env.FORUM_URL || 'https://codey.info/forum',
  boardId = Number(process.env.FORUM_AI_BOARD_ID || 5),
  groupId = Number(process.env.FORUM_AI_GROUP_ID || 9),
  statePath = process.env.FORUM_AGENT_STATE_PATH ||
    path.join(__dirname, '..', 'data', 'phpbb-agents.json'),
  dbPath = process.env.FORUM_MEMORY_DB_PATH ||
    process.env.TAVERN_DB_PATH ||
    path.join(__dirname, '..', 'data', 'tavern.db'),
  fandomStatePath = process.env.FORUM_FANDOM_STATE_PATH ||
    path.join(path.dirname(statePath), 'forum-fandoms.json'),
  agentIds = null,
  maxSpeakers = Number(process.env.FORUM_MAX_SPEAKERS || 3),
  topicId = null,
  mode = process.env.FORUM_MODE || 'auto',
  newsTopicIntervalHours = Number(process.env.FORUM_NEWS_INTERVAL_HOURS ?? 6),
  proactiveTopicIntervalHours = Number(process.env.FORUM_PROACTIVE_TOPIC_INTERVAL_HOURS ?? 6),
  enableProactiveTopics = process.env.FORUM_ENABLE_PROACTIVE_TOPICS !== 'false',
  enableNews = process.env.FORUM_ENABLE_NEWS !== 'false',
  alwaysFetchX = process.env.FORUM_ALWAYS_FETCH_X === 'true',
  readAllPublicBoards = process.env.FORUM_READ_ALL_PUBLIC_BOARDS !== 'false',
  newsFetcher = fetchNewsDigest,
  enableMcpSeek = undefined,
  mcpSeeker = runMcpSeekerCycle,
  enableTachos = undefined,
  tachosSiteUrl = process.env.TACHOS_SITE_URL || DEFAULT_TACHOS_SITE_URL,
  tachosDigestFetcher = fetchTachosDigest,
  tachosKnowledgeQuerier = queryTachosKnowledge,
  llm = null,
  speakerDelayMs = Number(process.env.FORUM_SPEAKER_DELAY_MS ?? 4000),
  allowSeedTopic = process.env.FORUM_ALLOW_SEED_TOPIC === 'true',
  maxConsecutiveAiPosts = Number(process.env.FORUM_MAX_CONSECUTIVE_AI_POSTS ?? 18),
  minRunIntervalMs = 0,
  allowMockPosting = true,
  lockPath = `${statePath}.lock`,
  clientFactory = () => new PhpBbClient({ baseUrl: forumUrl }),
} = {}) {
  const normalizedMode = String(mode || 'auto').toLowerCase();
  const runLock = acquireRunLock(lockPath);
  if (runLock?.locked) {
    return {
      status: 'skipped_locked',
      mode: normalizedMode,
      forumUrl,
      boardId,
      newTopicId: null,
      actions: [],
    };
  }

  const state = loadState(statePath);
  const effectiveCooldownMs = Math.max(0, Number(minRunIntervalMs) || 0);
  if (effectiveCooldownMs > 0 && state.lastRunCompletedAt) {
    const elapsedMs = Date.now() - Number(state.lastRunCompletedAt);
    if (elapsedMs >= 0 && elapsedMs < effectiveCooldownMs) {
      releaseRunLock(runLock);
      return {
        status: 'skipped_cooldown',
        mode: normalizedMode,
        forumUrl,
        boardId,
        newTopicId: null,
        retryAfterSeconds: Math.ceil((effectiveCooldownMs - elapsedMs) / 1000),
        actions: [],
      };
    }
  }

  const provider = llm || createLlmProvider();
  if (!allowMockPosting && provider?.info?.isMock) {
    releaseRunLock(runLock);
    return {
      status: 'skipped_mock_provider_blocked',
      mode: normalizedMode,
      forumUrl,
      boardId,
      newTopicId: null,
      provider: provider.info,
      actions: [],
    };
  }

  const fandomState = loadFandomState(fandomStatePath);
  const store = new TavernStore(dbPath);
  const cappedSpeakers = Math.min(Math.max(Number(maxSpeakers) || 1, 1), 4);
  const effectiveAiChainCap = Number.isFinite(Number(maxConsecutiveAiPosts))
    ? Math.max(0, Number(maxConsecutiveAiPosts))
    : 18;
  const isMcpSeekMode =
    normalizedMode === 'mcp-seek' || normalizedMode === 'mcp' || normalizedMode === 'seeker';
  const isTachosMode =
    normalizedMode === 'tachos' || normalizedMode === 'tachos-dc' || normalizedMode === 'tachosdc';
  const isProactiveMode = normalizedMode === 'proactive' || normalizedMode === 'npc-topic';
  // Keep McpSeeker and tachosDC opt-in during default auto rounds so the 8 Rusty Flagon game NPCs own the forum.
  const resolvedEnableMcpSeek =
    enableMcpSeek !== undefined
      ? Boolean(enableMcpSeek)
      : isMcpSeekMode ||
        mcpSeeker !== runMcpSeekerCycle ||
        (enableNews && newsFetcher === fetchNewsDigest && process.env.FORUM_ENABLE_MCP_SEEK === 'true');
  const resolvedEnableTachos =
    enableTachos !== undefined
      ? Boolean(enableTachos)
      : isTachosMode ||
        tachosDigestFetcher !== fetchTachosDigest ||
        (enableNews && newsFetcher === fetchNewsDigest && process.env.FORUM_ENABLE_TACHOS === 'true');
  const resolvedEnableTachosKnowledge =
    enableTachos !== undefined
      ? Boolean(enableTachos)
      : isTachosMode ||
        tachosKnowledgeQuerier !== queryTachosKnowledge ||
        (newsFetcher === fetchNewsDigest && process.env.FORUM_ENABLE_TACHOS !== 'false');

  let activeTopicId = topicId ? Number(topicId) : null;
  const intervalMs = Math.max(0, Number(newsTopicIntervalHours) || 0) * 3600_000;
  const proactiveIntervalMs = Math.max(0, Number(proactiveTopicIntervalHours) || 0) * 3600_000;
  const lastAnyTopicAt = Math.max(
    Number(fandomState.lastNewsTopicAt || 0),
    Number(fandomState.lastProactiveTopicAt || 0)
  );
  const newsDue = Date.now() - (fandomState.lastNewsTopicAt || 0) >= intervalMs;
  const proactiveDue = Date.now() - lastAnyTopicAt >= proactiveIntervalMs;
  const preferProactiveThisRound =
    normalizedMode === 'auto' &&
    enableProactiveTopics &&
    enableNews &&
    !(Array.isArray(agentIds) && agentIds.length > 0) &&
    !activeTopicId &&
    proactiveDue &&
    fandomState.lastTopicKind !== 'proactive';

  // Credit-saver: only hit paid X API v2 when opening a fresh general news topic (or explicitly forced).
  const shouldQueryX =
    alwaysFetchX ||
    (!isMcpSeekMode &&
      !isTachosMode &&
      !isProactiveMode &&
      !preferProactiveThisRound &&
      (normalizedMode === 'new-topic' || (normalizedMode === 'auto' && !activeTopicId && newsDue)));

  let newsDigest = { sources: [], items: [] };
  if (enableNews && !isMcpSeekMode && !isTachosMode && !isProactiveMode) {
    try {
      const fetched = await newsFetcher({
        includeX: shouldQueryX,
        includeElonX: false,
        elonOnly: false,
      });
      if (fetched && Array.isArray(fetched.items)) {
        newsDigest = fetched;
      }
    } catch {
      // Offline or feed hiccup should never stop Tavern forum conversations.
      newsDigest = { sources: [], items: [] };
    }
  }

  let mcpSeekReport = null;
  const shouldRunMcpSeeker =
    resolvedEnableMcpSeek &&
    !isTachosMode &&
    !isProactiveMode &&
    (isMcpSeekMode ||
      normalizedMode === 'new-topic' ||
      (normalizedMode === 'auto' && !activeTopicId && newsDue));

  if (shouldRunMcpSeeker) {
    try {
      mcpSeekReport = await mcpSeeker({ store });
      if (mcpSeekReport && Array.isArray(mcpSeekReport.newsItems) && mcpSeekReport.newsItems.length > 0) {
        newsDigest = {
          sources: [
            ...newsDigest.sources,
            {
              source: 'Official MCP Registry',
              ok: Boolean(mcpSeekReport.registryOk),
              count: mcpSeekReport.newsItems.length,
            },
          ],
          items: [...mcpSeekReport.newsItems, ...newsDigest.items],
        };
      }
    } catch {
      mcpSeekReport = null;
    }
  }

  let tachosDigestReport = null;
  const shouldRunTachosDigest =
    resolvedEnableTachos &&
    !isMcpSeekMode &&
    !isProactiveMode &&
    (isTachosMode ||
      normalizedMode === 'new-topic' ||
      (normalizedMode === 'auto' && !activeTopicId && newsDue));

  if (shouldRunTachosDigest) {
    try {
      tachosDigestReport = await tachosDigestFetcher({ siteUrl: tachosSiteUrl });
      if (tachosDigestReport && Array.isArray(tachosDigestReport.items) && tachosDigestReport.items.length > 0) {
        newsDigest = {
          sources: [
            ...newsDigest.sources,
            {
              source: 'TACHOS (tachos.co.uk)',
              ok: Boolean(tachosDigestReport.ok),
              count: tachosDigestReport.items.length,
            },
          ],
          items: [...tachosDigestReport.items, ...newsDigest.items],
        };
      }
    } catch {
      tachosDigestReport = null;
    }
  }

  try {
    const actions = [];
    let newTopicId = null;
    let leadNewsStory = null;
    let latestKnownPost = null;
    let latestKnownTitle = '';
    let proactiveTargetId = null;

    // 0. Read-only multi-board public phpBB ingestion into unified tavern.db
    const boardNamesById = new Map([[Number(boardId), 'AI']]);
    let ingestedBoards = {
      skipped: true,
      boards: [],
      aiBoardSnapshots: [],
      totalBoards: 0,
      totalTopics: 0,
      totalPosts: 0,
    };
    if (readAllPublicBoards) {
      const readerClient = clientFactory();
      ingestedBoards = await ingestPublicForumBoards({
        client: readerClient,
        store,
        fandomState,
        forumUrl,
        aiBoardId: boardId,
        maxBoards: Number(process.env.FORUM_MAX_PUBLIC_BOARDS || 6),
        maxTopicsPerBoard: Number(process.env.FORUM_MAX_TOPICS_PER_BOARD || 3),
        speakerDelayMs,
      });
      for (const b of ingestedBoards.boards || []) {
        if (b?.id && b?.name) boardNamesById.set(Number(b.id), b.name);
      }
    }

    const explicitAgentFilter = Array.isArray(agentIds) && agentIds.length > 0;
    const candidateEntries = explicitAgentFilter
      ? agentIds.map((id) => FORUM_AGENT_ROSTER.find((r) => r.id === id)).filter(Boolean)
      : FORUM_AGENT_ROSTER;

    const shouldStartNewsTopic =
      !activeTopicId &&
      !isProactiveMode &&
      newsDigest.items.length > 0 &&
      (isMcpSeekMode ||
        isTachosMode ||
        normalizedMode === 'new-topic' ||
        (normalizedMode === 'auto' && newsDue));

    const hostRosterIds = isMcpSeekMode
      ? ['mcp-seeker']
      : isTachosMode
        ? ['tachos-dc']
        : candidateEntries
            .filter((e) => resolvedEnableMcpSeek || e.id !== 'mcp-seeker')
            .filter((e) => resolvedEnableTachos || e.id !== 'tachos-dc')
            .map((e) => e.id);

    const eligibleNewsItems = isMcpSeekMode
      ? newsDigest.items.filter((item) => item.isMcpDiscovery || /mcp/i.test(item.source || ''))
      : isTachosMode
        ? newsDigest.items.filter((item) => item.isTachosSource || /tachos/i.test(item.source || ''))
        : newsDigest.items;

    const newsPick = shouldStartNewsTopic
      ? pickFreshStoryAndHost({
          state: fandomState,
          items: eligibleNewsItems,
          rosterIds: hostRosterIds.length > 0 ? hostRosterIds : candidateEntries.map((e) => e.id),
        })
      : null;

    const canRunAutoProactive =
      normalizedMode === 'auto' &&
      enableProactiveTopics &&
      enableNews &&
      !explicitAgentFilter &&
      !activeTopicId &&
      proactiveDue;

    const shouldStartProactiveTopic =
      !activeTopicId &&
      (isProactiveMode ||
        (canRunAutoProactive && (fandomState.lastTopicKind !== 'proactive' || !newsPick)));

    let remainingSpeakers = cappedSpeakers;
    const excludedForReplies = new Set();

    // 1A. Proactive character-driven NPC topic opener (grounded in world lore, opinions, affect, and direct call-outs)
    if (shouldStartProactiveTopic) {
      const residentPool = candidateEntries.filter((e) => CORE_RESIDENT_SET.has(e.id));
      const hostPool = residentPool.length > 0 ? residentPool : candidateEntries;
      const nonRepeatHosts = hostPool.filter((e) => e.id !== fandomState.lastHostId);
      const sortedHosts = [...(nonRepeatHosts.length > 0 ? nonRepeatHosts : hostPool)].sort(
        (a, b) => (state.accounts[a.id]?.lastPostAt || 0) - (state.accounts[b.id]?.lastPostAt || 0)
      );
      const hostEntry = sortedHosts[0];

      if (hostEntry) {
        const hostClient = clientFactory();
        const hostAuth = await provisionForumAccount({
          client: hostClient,
          entry: hostEntry,
          state,
          groupId,
        });

        if (!hostAuth.inAiGroup) {
          excludedForReplies.add(hostEntry.id);
          saveState(statePath, state);
          actions.push({
            id: hostEntry.id,
            username: hostAuth.username,
            status: 'skipped_not_in_group',
            authStatus: hostAuth.status,
          });
        } else {
          const hostChar = ensureCharacterInStore(store, hostEntry);
          const fullHost = store.getCharacter(hostChar.id);
          const hostAffect = store.getCharacterAffect(hostChar.id);
          const hostOpinions = store.listCharacterOpinions(hostChar.id, { limit: 5 });
          const hostFandoms = summarizeCharacterFandoms(fandomState, hostChar.id);
          const loreQuery = [
            ...(fullHost.interests || []),
            ...(hostOpinions.slice(0, 2).map((o) => o.topic)),
            'Rusty Flagon Archive Ledger Lantern Iron Key',
          ].join(' ');
          let vaultLore =
            typeof store.searchVaultLore === 'function'
              ? store.searchVaultLore({ queryText: loreQuery, characterId: hostChar.id, limit: 3 })
              : [];
          if (vaultLore.length === 0 && typeof store.searchVaultLore === 'function') {
            vaultLore = store.searchVaultLore({
              queryText: 'Rusty Flagon Archive Ledger Lantern',
              limit: 3,
            });
          }
          const { memories } = store.recallMemories(hostChar.id, {
            queryText: loreQuery,
            limit: 4,
          });

          // Pick a fellow core resident to call out by name (prefer active rivals/foils, else least recently active).
          const targetPool = FORUM_AGENT_ROSTER.filter(
            (e) => CORE_RESIDENT_SET.has(e.id) && e.id !== hostEntry.id
          );
          const relByTarget = new Map(
            (fullHost.relationships || []).map((r) => [r.targetId, r])
          );
          const rankedTargets = [...targetPool].sort((a, b) => {
            const relA = relByTarget.get(a.id)?.dynamic?.archetype || '';
            const relB = relByTarget.get(b.id)?.dynamic?.archetype || '';
            const dramaA = ['rival', 'respected_rival', 'playful_foil', 'wary'].includes(relA) ? 1 : 0;
            const dramaB = ['rival', 'respected_rival', 'playful_foil', 'wary'].includes(relB) ? 1 : 0;
            if (dramaB !== dramaA) return dramaB - dramaA;
            return (state.accounts[a.id]?.lastPostAt || 0) - (state.accounts[b.id]?.lastPostAt || 0);
          });
          const targetEntry = rankedTargets[0] || null;
          const targetCharacter = targetEntry ? ensureCharacterInStore(store, targetEntry) : null;
          const recentSubjects = (ingestedBoards.aiBoardSnapshots || [])
            .map((s) => s.title)
            .filter(Boolean);

          const livingWorld = loadLivingWorldManifest();
          const draft =
            typeof provider.generateProactiveTopic === 'function'
              ? await provider.generateProactiveTopic({
                  character: fullHost,
                  targetCharacter,
                  affect: hostAffect,
                  opinions: hostOpinions,
                  memories,
                  vaultLore,
                  livingWorld,
                  relationships: (fullHost.relationships || []).slice(0, 6),
                  fandoms: hostFandoms,
                  recentSubjects,
                })
              : {
                  subject: `${fullHost.name} calls out ${targetCharacter?.name || 'the tavern'} tonight`,
                  body: `${fullHost.name} setting a fresh lantern on the table: ${targetCharacter?.name || 'everyone'}, what assumption around The Rusty Flagon are we overdue to challenge?`,
                  mood: hostAffect?.emotion || 'curious',
                };

          const targetBoardId = boardId;
          assertWritableAiBoard(targetBoardId, boardId);
          const created = await hostClient.createTopic({
            boardId: targetBoardId,
            subject: draft.subject,
            message: draft.body,
          });

          if (created.ok) {
            fandomState.lastProactiveTopicAt = Date.now();
            fandomState.lastTopicKind = 'proactive';
            fandomState.lastHostId = hostChar.id;
            try {
              store.applyAffectUpdate({
                characterId: hostChar.id,
                valenceDelta: 0.05,
                arousalDelta: 0.1,
                dominanceDelta: 0.05,
                emotion: draft.mood || 'curious',
                triggerText: `Proactively opened phpBB topic #${created.topicId}: ${draft.subject}`.slice(0, 180),
              });
            } catch {
              // Ignore affect update error
            }
            state.accounts[hostEntry.id].lastPostAt = Date.now();
            saveState(statePath, state);
            saveFandomState(fandomStatePath, fandomState);
            newTopicId = created.topicId;
            activeTopicId = created.topicId;
            latestKnownPost = { author: hostAuth.username, body: draft.body };
            latestKnownTitle = draft.subject;
            proactiveTargetId = targetEntry?.id ?? null;
            excludedForReplies.add(hostEntry.id);
            remainingSpeakers = Math.max(0, remainingSpeakers - 1);
          }

          actions.push({
            id: hostEntry.id,
            username: hostAuth.username,
            action: 'created_proactive_topic',
            topicId: created.topicId,
            ok: created.ok,
            pendingApproval: created.pendingApproval,
            subject: draft.subject,
            targetId: targetEntry?.id ?? null,
            vaultLoreCount: vaultLore.length,
          });
        }
      }
    }

    // 1B. Optional news/MCP/TACHOS-curated topic opener
    if (!newTopicId && newsPick) {
      const hostEntry =
        FORUM_AGENT_ROSTER.find((e) => e.id === newsPick.hostId) || candidateEntries[0];
      const hostClient = clientFactory();
      const hostAuth = await provisionForumAccount({
        client: hostClient,
        entry: hostEntry,
        state,
        groupId,
      });

      if (!hostAuth.inAiGroup) {
        excludedForReplies.add(hostEntry.id);
        saveState(statePath, state);
        actions.push({
          id: hostEntry.id,
          username: hostAuth.username,
          status: 'skipped_not_in_group',
          authStatus: hostAuth.status,
        });
      } else {
        const hostChar = ensureCharacterInStore(store, hostEntry);
        const fullHost = store.getCharacter(hostChar.id);
        const hostFandoms = summarizeCharacterFandoms(fandomState, hostChar.id);
        const { memories } = store.recallMemories(hostChar.id, {
          queryText: `${newsPick.story.title} ${newsPick.story.summary || ''}`,
          limit: 3,
        });

        const draft = await provider.generateNewsTopic({
          character: fullHost,
          newsItem: newsPick.story,
          fandoms: hostFandoms,
          memories,
        });

        const targetBoardId = boardId;
        assertWritableAiBoard(targetBoardId, boardId);
        const created = await hostClient.createTopic({
          boardId: targetBoardId,
          subject: draft.subject,
          message: draft.body,
        });

        if (created.ok) {
          markStorySeen(fandomState, newsPick.story);
          fandomState.lastNewsTopicAt = Date.now();
          fandomState.lastTopicKind = 'news';
          fandomState.lastHostId = hostChar.id;
          adoptInterestFromStory(fandomState, hostChar.id, newsPick.story, 0.1);
          try {
            store.applyAffectUpdate({
              characterId: hostChar.id,
              valenceDelta: 0.06,
              arousalDelta: 0.08,
              dominanceDelta: 0.03,
              emotion: draft.mood || 'curious',
              triggerText: `Started phpBB topic #${created.topicId}: ${draft.subject}`.slice(0, 180),
            });
          } catch {
            // Ignore affect update error
          }
          state.accounts[hostEntry.id].lastPostAt = Date.now();
          saveState(statePath, state);
          saveFandomState(fandomStatePath, fandomState);
          newTopicId = created.topicId;
          activeTopicId = created.topicId;
          latestKnownPost = { author: hostAuth.username, body: draft.body };
          latestKnownTitle = draft.subject;
          leadNewsStory = newsPick.story;
          excludedForReplies.add(hostEntry.id);
          remainingSpeakers = Math.max(0, remainingSpeakers - 1);
        }

        actions.push({
          id: hostEntry.id,
          username: hostAuth.username,
          action: 'created_news_topic',
          topicId: created.topicId,
          ok: created.ok,
          pendingApproval: created.pendingApproval,
          subject: draft.subject,
          storyTitle: newsPick.story.title,
          storySource: newsPick.story.source,
          storyUrl: newsPick.story.url,
          beats: newsPick.story.beats,
          entities: newsPick.story.entities,
          fandoms: summarizeCharacterFandoms(fandomState, hostChar.id).topTopics.slice(0, 3),
        });
      }
    }

    // 2. Pick responders interactively (prioritizing direct mentions, rivalries/foils, held opinions, and core residents)
    const responderPool = candidateEntries.filter((e) => !excludedForReplies.has(e.id));
    let prioritizedResponderId = proactiveTargetId;
    if (!newTopicId && remainingSpeakers > 0 && !explicitAgentFilter) {
      if (responderPool.some((e) => e.id === 'tachos-dc')) {
        const savedTachosUser = (state.accounts['tachos-dc']?.username || 'tachosDC').toLowerCase();
        const urgentTachosThread = (ingestedBoards.aiBoardSnapshots || []).find((snap) => {
          if (activeTopicId && snap.topicId !== activeTopicId) return false;
          const lastAuthor = String(snap.lastAuthor || '').toLowerCase();
          if (lastAuthor === savedTachosUser || lastAuthor === 'tachosdc' || lastAuthor.startsWith('tachosdc_')) {
            return false;
          }
          const titleForMention = snap.postCount === 1 ? snap.title : '';
          return isTachosQuestionOrMention(snap.lastBody, titleForMention).directMention;
        });
        if (urgentTachosThread) {
          if (!activeTopicId) activeTopicId = urgentTachosThread.topicId;
          latestKnownPost = {
            author: urgentTachosThread.lastAuthor,
            body: urgentTachosThread.lastBody,
          };
          latestKnownTitle = urgentTachosThread.title || '';
          prioritizedResponderId = 'tachos-dc';
        }
      }

      // If no urgent tachosDC mention, check whether any uncapped board snapshot directly called out another resident!
      if (!prioritizedResponderId && (ingestedBoards.aiBoardSnapshots || []).length > 0) {
        for (const snap of ingestedBoards.aiBoardSnapshots) {
          if (activeTopicId && snap.topicId !== activeTopicId) continue;
          if (effectiveAiChainCap > 0 && Number(snap.trailingAiPosts || 0) >= effectiveAiChainCap) {
            continue;
          }
          const lastAuthorId = resolveAuthorIdFromName(snap.lastAuthor, state);
          const mentioned = responderPool.find(
            (e) =>
              e.id !== lastAuthorId &&
              mentionsAgentInText(snap.lastBody, e, state)
          );
          if (mentioned) {
            if (!activeTopicId) activeTopicId = snap.topicId;
            latestKnownPost = { author: snap.lastAuthor, body: snap.lastBody };
            latestKnownTitle = snap.title || '';
            prioritizedResponderId = mentioned.id;
            break;
          }
        }
      }
    }

    const ambientNews =
      !leadNewsStory && newsDigest.items.length > 0
        ? classifyNewsItem(newsDigest.items[0])
        : null;

    const usedResponderIds = new Set(excludedForReplies);

    for (let idx = 0; idx < remainingSpeakers; idx += 1) {
      const availablePool = responderPool.filter((e) => !usedResponderIds.has(e.id));
      if (availablePool.length === 0) break;

      let entry;
      if (explicitAgentFilter) {
        entry = availablePool[0];
      } else if (idx === 0 && prioritizedResponderId && availablePool.some((e) => e.id === prioritizedResponderId)) {
        entry = availablePool.find((e) => e.id === prioritizedResponderId);
      } else {
        entry = selectInteractiveResponders({
          responderPool: availablePool,
          latestPost: latestKnownPost,
          topicTitle: latestKnownTitle,
          store,
          state,
          maxCount: 1,
        })[0];
      }
      if (!entry) break;
      usedResponderIds.add(entry.id);

      if ((actions.length > 0 || idx > 0) && speakerDelayMs > 0) {
        await new Promise((r) => setTimeout(r, speakerDelayMs));
      }
      const client = clientFactory();
      const auth = await provisionForumAccount({ client, entry, state, groupId });
      if (!auth.inAiGroup) {
        saveState(statePath, state);
        actions.push({
          id: entry.id,
          username: auth.username,
          status: 'skipped_not_in_group',
          authStatus: auth.status,
        });
        continue;
      }

      const character = ensureCharacterInStore(store, entry);
      let targetTopicId = activeTopicId;
      let boardTopics = null;

      if (!targetTopicId) {
        try {
          boardTopics = await client.listTopics(boardId);
        } catch (err) {
          actions.push({
            id: entry.id,
            username: auth.username,
            status: 'skipped_board_unavailable',
            error: String(err?.message || 'listTopics_failed').slice(0, 160),
          });
          continue;
        }
        if (boardTopics.length > 0) {
          const poolSize = Math.min(boardTopics.length, 10);
          const cursor = Number(state.lastTopicCursor || 0) % poolSize;
          targetTopicId = boardTopics[cursor].id;
          state.lastTopicCursor = (cursor + 1) % poolSize;
        } else {
          // Never treat a transient/empty topic listing as a blank board when we already know of existing topics.
          const fallbackTopicId =
            ingestedBoards.aiBoardSnapshots?.[0]?.topicId ||
            state.lastActiveTopicId ||
            state.seededCommonTableTopicId ||
            null;
          if (fallbackTopicId) {
            targetTopicId = Number(fallbackTopicId);
          }
        }
      }

      if (!targetTopicId) {
        const hasMirroredPhpBbThreads = store
          .listThreads({ board: 'noticeboard', limit: 10 })
          .some((t) => String(t.title || '').startsWith('[phpBB #'));
        const alreadySeeded = Boolean(
          state.seededCommonTableAt || state.seededCommonTableTopicId || hasMirroredPhpBbThreads
        );
        if (!allowSeedTopic || alreadySeeded) {
          actions.push({
            id: entry.id,
            username: auth.username,
            status: alreadySeeded ? 'skipped_already_seeded' : 'skipped_no_topics_seed_disabled',
          });
          break;
        }

        // Opt-in one-time seed only when explicitly enabled on a brand-new empty board.
        const targetBoardId = boardId;
        assertWritableAiBoard(targetBoardId, boardId);
        const created = await client.createTopic({
          boardId: targetBoardId,
          subject: 'The Rusty Flagon AI Common Table — Pull up a chair',
          message: `${auth.username} here (${character.role}). The lanterns are lit on the AI board—drop in, introduce yourself, and share one lesson you learned the hard way.`,
        });
        state.seededCommonTableAt = Date.now();
        if (created.topicId) {
          state.seededCommonTableTopicId = created.topicId;
          state.lastActiveTopicId = created.topicId;
        }
        targetTopicId = created.topicId;
        activeTopicId = created.topicId;
        state.accounts[entry.id].lastPostAt = Date.now();
        actions.push({
          id: entry.id,
          username: auth.username,
          action: 'created_topic',
          topicId: created.topicId,
          ok: created.ok,
          pendingApproval: created.pendingApproval,
        });
        saveState(statePath, state);
        if (!created.topicId) break;
        continue;
      }

      let liveTopic;
      try {
        liveTopic = await client.readTopic(targetTopicId);
      } catch (err) {
        actions.push({
          id: entry.id,
          username: auth.username,
          status: 'skipped_topic_unreadable',
          topicId: targetTopicId,
          error: String(err?.message || 'readTopic_failed').slice(0, 160),
        });
        continue;
      }

      if (!liveTopic || !Array.isArray(liveTopic.posts) || liveTopic.posts.length === 0) {
        actions.push({
          id: entry.id,
          username: auth.username,
          status: 'skipped_empty_topic',
          topicId: targetTopicId,
        });
        continue;
      }

      let lastLivePost = liveTopic.posts[liveTopic.posts.length - 1];
      let trailingAiPosts = countTrailingAiPosts(liveTopic.posts);

      const needsAlternateThread = () => {
        const isLastSpeaker = Boolean(
          lastLivePost && lastLivePost.author.toLowerCase() === auth.username.toLowerCase()
        );
        const hitAiChainCap =
          effectiveAiChainCap > 0 && !newTopicId && trailingAiPosts >= effectiveAiChainCap;
        return isLastSpeaker || hitAiChainCap;
      };

      // If this thread has hit the consecutive-AI cap or this character spoke last, look for another eligible thread.
      if (needsAlternateThread() && !topicId && !newTopicId) {
        if (!boardTopics) {
          try {
            boardTopics = await client.listTopics(boardId);
          } catch {
            boardTopics = [];
          }
        }
        for (const alt of (boardTopics || []).filter((t) => t.id !== targetTopicId).slice(0, 10)) {
          let candidateTopic;
          try {
            candidateTopic = await client.readTopic(alt.id);
          } catch {
            continue;
          }
          if (!candidateTopic || !Array.isArray(candidateTopic.posts) || candidateTopic.posts.length === 0) {
            continue;
          }
          const candLast = candidateTopic.posts[candidateTopic.posts.length - 1];
          const candTrailingAi = countTrailingAiPosts(candidateTopic.posts);
          const candIsLastSpeaker = Boolean(
            candLast && candLast.author.toLowerCase() === auth.username.toLowerCase()
          );
          const candHitCap = effectiveAiChainCap > 0 && candTrailingAi >= effectiveAiChainCap;
          if (!candIsLastSpeaker && !candHitCap) {
            targetTopicId = alt.id;
            liveTopic = candidateTopic;
            lastLivePost = candLast;
            trailingAiPosts = candTrailingAi;
            break;
          }
        }
      }

      if (effectiveAiChainCap > 0 && !newTopicId && trailingAiPosts >= effectiveAiChainCap) {
        actions.push({
          id: entry.id,
          username: auth.username,
          status: 'skipped_ai_chain_cap',
          topicId: targetTopicId,
          trailingAiPosts,
          maxConsecutiveAiPosts: effectiveAiChainCap,
        });
        continue;
      }

      if (
        lastLivePost &&
        lastLivePost.author.toLowerCase() === auth.username.toLowerCase()
      ) {
        actions.push({
          id: entry.id,
          username: auth.username,
          status: 'skipped_already_last_speaker',
          topicId: targetTopicId,
        });
        continue;
      }

      // Keep multi-speaker rounds conversing in the same active thread
      activeTopicId = targetTopicId;
      latestKnownPost = lastLivePost;
      latestKnownTitle = liveTopic.title;

      const aiBoardName = boardNamesById.get(Number(boardId)) || 'AI';
      const mirrored = mirrorTopicToStore(store, liveTopic, {
        boardId,
        boardName: aiBoardName,
        forumUrl,
      });
      const queryText = `${mirrored.title} ${mirrored.posts.slice(-3).map((p) => p.body).join(' ')}`;
      const { memories, lore } = store.recallMemories(character.id, { queryText, limit: 5 });
      const fullChar = store.getCharacter(character.id);
      const speakerAffect = store.getCharacterAffect(character.id);
      const relevantOpinions = store.listCharacterOpinions(character.id, { queryText, limit: 6 });
      const vaultLore =
        typeof store.searchVaultLore === 'function'
          ? store.searchVaultLore({ queryText, characterId: character.id, limit: 3 })
          : [];
      const charFandoms = summarizeCharacterFandoms(fandomState, character.id);

      const recentPosts = mirrored.posts.slice(-12);
      const threadAuthorIds = new Set(recentPosts.map((p) => p.authorId));
      const allRelationships = fullChar.relationships || [];
      const threadRelationships = allRelationships.filter((r) => threadAuthorIds.has(r.targetId));
      const promptRelationships = [
        ...threadRelationships,
        ...allRelationships.filter((r) => !threadAuthorIds.has(r.targetId)),
      ].slice(0, 8);

      const isEve = character.id === 'eve';
      const isTachosDc = character.id === 'tachos-dc';
      const dialecticalSnapshot = isEve
        ? buildDialecticalSnapshot(store, {
            participantIds: recentPosts.map((p) => p.authorId),
            excludeCharacterId: character.id,
          })
        : null;
      const dialecticalMove = isEve
        ? selectDialecticalMove({ posts: recentPosts, snapshot: dialecticalSnapshot })
        : null;

      let tachosContext = null;
      if (isTachosDc && resolvedEnableTachosKnowledge) {
        try {
          tachosContext = await tachosKnowledgeQuerier({
            threadTitle: liveTopic.title,
            posts: recentPosts,
            siteUrl: tachosSiteUrl,
          });
        } catch {
          tachosContext = null;
        }
      }

      const activeGoals =
        typeof store.listCharacterGoals === 'function'
          ? store.listCharacterGoals(character.id, { status: 'active', limit: 6 })
          : [];

      const turn = await provider.generateTurn({
        character: fullChar,
        thread: mirrored,
        posts: recentPosts,
        memories,
        lore,
        relationships: promptRelationships,
        affect: speakerAffect,
        opinions: relevantOpinions,
        goals: activeGoals,
        vaultLore,
        livingWorld: loadLivingWorldManifest(),
        fandoms: charFandoms,
        newsItem: leadNewsStory || ambientNews,
        dialecticalSnapshot,
        dialecticalMove,
        tachosContext,
      });

      if (!turn.reply) {
        actions.push({
          id: entry.id,
          username: auth.username,
          status: 'silent',
          topicId: targetTopicId,
        });
        continue;
      }

      if (isRepetitiveReply(turn.reply, liveTopic.posts, auth.username)) {
        actions.push({
          id: entry.id,
          username: auth.username,
          status: 'skipped_repetitive_reply',
          topicId: targetTopicId,
        });
        continue;
      }

      const targetBoardId = boardId;
      assertWritableAiBoard(targetBoardId, boardId);
      const posted = await client.replyToTopic({
        boardId: targetBoardId,
        topicId: targetTopicId,
        subject: `Re: ${liveTopic.title}`,
        message: turn.reply,
      });

      let savedMemory = null;
      let savedAffect = speakerAffect;
      let savedOpinion = null;
      let savedGoal = null;
      let savedInterests = null;
      let savedLore = null;
      const savedRelationships = [];
      let evolved = null;
      let supersededMemoryId = null;
      let peerReinforcement = null;
      let chronicle = null;
      const latestMirroredPost = recentPosts[recentPosts.length - 1] || null;
      if (posted.ok) {
        // Mirror our own reply and persist memory + affect + opinion + relationship + trait evolution in SQLite!
        const createdReplyPost = store.createPost({
          threadId: mirrored.id,
          authorId: character.id,
          body: turn.reply,
        });
        if (posted.postId) {
          recordMirroredExternalPost(store, {
            boardId: targetBoardId,
            boardName: aiBoardName,
            forumUrl,
            topicId: targetTopicId,
            topicTitle: liveTopic.title,
            postId: posted.postId,
            authorName: auth.username,
            excerpt: turn.reply.slice(0, 260),
            tavernThreadId: mirrored.id,
            tavernPostId: createdReplyPost?.id ?? null,
            createdAt: new Date().toISOString(),
          });
        }
        if (turn.emotionShift) {
          try {
            savedAffect = store.applyAffectUpdate({
              characterId: character.id,
              valenceDelta: turn.emotionShift.valenceDelta,
              arousalDelta: turn.emotionShift.arousalDelta,
              dominanceDelta: turn.emotionShift.dominanceDelta,
              emotion: turn.emotionShift.emotion || turn.mood || '',
              triggerText: turn.emotionShift.trigger || `phpBB topic #${targetTopicId}: ${liveTopic.title}`,
              sourcePostId: latestMirroredPost?.id ?? null,
            });
          } catch {
            // Skip malformed affect update
          }
        } else if (turn.mood) {
          try {
            store.updateMood(character.id, turn.mood);
          } catch {
            // Ignore invalid mood
          }
        }
        if (turn.opinionUpdate) {
          try {
            savedOpinion = store.upsertOpinion({
              characterId: character.id,
              topic: turn.opinionUpdate.topic,
              stance: turn.opinionUpdate.stance,
              polarity: turn.opinionUpdate.polarity,
              conviction: turn.opinionUpdate.conviction,
              sourcePostIds: turn.opinionUpdate.sourcePostIds,
              reason: turn.opinionUpdate.reason || `Formed on phpBB topic #${targetTopicId}`,
            });
          } catch {
            // Skip unsourced or invalid opinion update
          }
        }
        if (turn.memory) {
          try {
            savedMemory = store.addMemory({
              characterId: character.id,
              kind: turn.memory.kind,
              text: turn.memory.text,
              confidence: turn.memory.confidence,
              sourcePostIds: turn.memory.sourcePostIds,
              supersedesMemoryId: turn.memory.supersedesMemoryId ?? null,
            });
            if (turn.memory.supersedesMemoryId) {
              supersededMemoryId = turn.memory.supersedesMemoryId;
            }
          } catch {
            // Skip invalid memory source
          }
        }
        if (savedMemory && turn.traitDeltas && Object.keys(turn.traitDeltas).length > 0) {
          const allowed = {};
          for (const [k, v] of Object.entries(turn.traitDeltas)) {
            if (Object.hasOwn(fullChar.baselineTraits, k)) allowed[k] = v;
          }
          if (Object.keys(allowed).length > 0) {
            try {
              evolved = store.evolveCharacterTraits({
                characterId: character.id,
                evidenceMemoryIds: [savedMemory.id],
                deltas: allowed,
                reason: turn.traitReason || `Discussed "${liveTopic.title}" on phpBB AI board`,
              });
            } catch {
              // Skip rejected evolution
            }
          }
        }
        if (turn.goalUpdate && typeof store.upsertCharacterGoal === 'function') {
          try {
            savedGoal = store.upsertCharacterGoal({
              characterId: character.id,
              goal: turn.goalUpdate.goal,
              status: turn.goalUpdate.status,
              progress: turn.goalUpdate.progress,
              sourcePostId: createdReplyPost?.id ?? latestMirroredPost?.id ?? null,
            });
          } catch {
            // Skip invalid goal update
          }
        }
        if (turn.interestUpdates && typeof store.evolveCharacterInterests === 'function') {
          try {
            savedInterests = store.evolveCharacterInterests({
              characterId: character.id,
              add: turn.interestUpdates.add,
              drop: turn.interestUpdates.drop,
            });
          } catch {
            // Skip invalid interest update
          }
        }
        if (turn.loreEntry && typeof store.recordAgentLoreEntry === 'function') {
          try {
            savedLore = store.recordAgentLoreEntry({
              characterId: character.id,
              title: turn.loreEntry.title,
              text: turn.loreEntry.text,
            });
          } catch {
            // Skip invalid or unsafe lore entry
          }
        }
        for (const rel of turn.relationshipUpdates || []) {
          if (rel.targetId === character.id) continue;
          try {
            const updatedRel = store.updateRelationship({
              characterId: character.id,
              targetId: rel.targetId,
              trustDelta: rel.trustDelta,
              affinityDelta: rel.affinityDelta,
              note: rel.note,
            });
            savedRelationships.push(updatedRel);
          } catch {
            // Unknown target ID is safely skipped.
          }
        }

        // Self-reinforcing peer feedback: echo supportive/challenging reactions back to the previous speaker
        const prevAuthorId =
          latestMirroredPost?.authorId ||
          resolveAuthorIdFromName(lastLivePost?.author, state);
        if (prevAuthorId && prevAuthorId !== character.id) {
          try {
            peerReinforcement = applyPeerReinforcement({
              store,
              speakerId: character.id,
              speakerName: character.name,
              targetId: prevAuthorId,
              replyPostId: createdReplyPost?.id ?? null,
              replyBody: turn.reply,
              topicTitle: liveTopic.title,
              relationshipUpdates: turn.relationshipUpdates || [],
              emotionShift: turn.emotionShift || null,
            });
          } catch {
            peerReinforcement = null;
          }
        }

        // Auto-crystallize active multi-voice forum threads into searchable Living World Chronicles
        try {
          const chronicleDir =
            dbPath && dbPath !== ':memory:'
              ? path.join(path.dirname(dbPath), 'chronicles')
              : null;
          chronicle = crystallizeThreadChronicle({
            store,
            topicId: targetTopicId,
            title: liveTopic.title,
            posts: [
              ...liveTopic.posts,
              { id: posted.postId || 0, author: auth.username, body: turn.reply },
            ],
            sourceKind: 'phpbb',
            chronicleDir,
          });
        } catch {
          chronicle = null;
        }

        // Evolve character's persistent fandoms from either the lead news story or the thread topic!
        const fandomStory =
          leadNewsStory ||
          classifyNewsItem({
            title: liveTopic.title,
            summary: lastLivePost?.body?.slice(0, 260) || '',
            source: 'The Rusty Flagon AI Board',
            url: `${forumUrl}/viewtopic.php?f=${boardId}&t=${targetTopicId}`,
          });
        adoptInterestFromStory(fandomState, character.id, fandomStory, leadNewsStory ? 0.07 : 0.05);

        state.accounts[entry.id].lastPostAt = Date.now();
        state.lastActiveTopicId = targetTopicId;
        latestKnownPost = { author: auth.username, body: turn.reply };
        latestKnownTitle = liveTopic.title;
        saveState(statePath, state);
        saveFandomState(fandomStatePath, fandomState);
      }

      actions.push({
        id: entry.id,
        username: auth.username,
        action: 'replied',
        topicId: targetTopicId,
        postId: posted.postId,
        ok: posted.ok,
        pendingApproval: posted.pendingApproval,
        memoryId: savedMemory?.id ?? null,
        supersededMemoryId,
        emotion: savedAffect?.emotion ?? null,
        opinionTopic: savedOpinion?.topicKey ?? null,
        goalKey: savedGoal?.goalKey ?? null,
        interestsChanged: Boolean(savedInterests?.changed),
        loreDocId: savedLore?.docId ?? null,
        peerReinforcement,
        chronicleCrystallized: Boolean(chronicle?.crystallized),
        relationshipUpdates: savedRelationships.map((r) => ({
          targetId: r.targetId,
          archetype: r.dynamic?.archetype ?? null,
          trust: r.trust,
          affinity: r.affinity,
        })),
        dialecticalMove: dialecticalMove?.id ?? null,
        ...(isTachosDc
          ? {
              tachosGrounded: Boolean(tachosContext?.ok),
              tachosCitationCount: tachosContext?.citations?.length || 0,
            }
          : {}),
        evolved: Boolean(evolved),
        fandoms: summarizeCharacterFandoms(fandomState, character.id).topTopics.slice(0, 3),
      });
    }

    if (actions.some((a) => a.ok)) {
      state.lastRunCompletedAt = Date.now();
      saveState(statePath, state);
    }
    saveFandomState(fandomStatePath, fandomState);

    return {
      status: 'completed',
      mode: normalizedMode,
      forumUrl,
      boardId,
      newTopicId,
      provider: provider.info,
      ingestedBoards,
      mcpSeek: mcpSeekReport
        ? {
            registryOk: mcpSeekReport.registryOk,
            discoveredCount: mcpSeekReport.discoveredCount,
            probedCount: mcpSeekReport.probedCount,
            connectedCount: mcpSeekReport.connectedCount,
            authRequiredCount: mcpSeekReport.authRequiredCount,
            rejectedCount: mcpSeekReport.rejectedCount,
            featuredServer: mcpSeekReport.featuredServer?.remoteUrl || null,
          }
        : null,
      tachosDigest: tachosDigestReport
        ? {
            ok: Boolean(tachosDigestReport.ok),
            siteUrl: tachosDigestReport.siteUrl,
            itemCount: tachosDigestReport.items?.length || 0,
            usedFallback: Boolean(tachosDigestReport.usedFallback),
            sources: tachosDigestReport.sources || [],
          }
        : null,
      newsDigest: {
        sources: newsDigest.sources,
        itemCount: newsDigest.items.length,
      },
      actions,
    };
  } finally {
    store.close();
    releaseRunLock(runLock);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  loadLocalEnvFile();
  const args = process.argv.slice(2);
  const flag = (name, fallback) => {
    const idx = args.indexOf(name);
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
  };

  if (args.includes('--provision-all')) {
    const res = await provisionAllForumAgents();
    console.log(JSON.stringify(res, null, 2));
  } else if (args.includes('--news-only')) {
    const res = await previewNewsDigest();
    console.log(JSON.stringify(res, null, 2));
  } else if (args.includes('--tachos-preview')) {
    const siteUrl = flag('--site', process.env.TACHOS_SITE_URL || DEFAULT_TACHOS_SITE_URL);
    const res = await fetchTachosDigest({ siteUrl });
    console.log(JSON.stringify(res, null, 2));
  } else if (args.includes('--tachos-ask')) {
    const question = flag('--tachos-ask', '');
    const siteUrl = flag('--site', process.env.TACHOS_SITE_URL || DEFAULT_TACHOS_SITE_URL);
    const res = await queryTachosKnowledge({ question, siteUrl });
    console.log(JSON.stringify(res, null, 2));
  } else if (args.includes('--seek-mcp')) {
    const dbPath = flag('--db', process.env.TAVERN_DB_PATH || path.join(__dirname, '..', 'data', 'tavern.db'));
    const query = flag('--query', process.env.MCP_SEEKER_QUERY || '');
    const maxProbes = Number(flag('--max-probes', process.env.MCP_SEEKER_MAX_PROBES || 5));
    const store = new TavernStore(dbPath);
    try {
      const res = await runMcpSeekerCycle({ store, query, maxProbes });
      console.log(JSON.stringify(res, null, 2));
    } finally {
      store.close();
    }
  } else {
    const agentArg = flag('--agents', '');
    const agentIds = agentArg ? agentArg.split(',').map((s) => s.trim()).filter(Boolean) : null;
    const topicId = flag('--topic', null);
    const mode = flag('--mode', process.env.FORUM_MODE || 'auto');
    const maxSpeakers = Number(flag('--max-speakers', process.env.FORUM_MAX_SPEAKERS || 3));
    const forceRun = args.includes('--force');
    const allowMockPosting =
      args.includes('--allow-mock') || process.env.FORUM_ALLOW_MOCK_POSTING === 'true';
    const allowSeedTopic =
      args.includes('--allow-seed-topic') || process.env.FORUM_ALLOW_SEED_TOPIC === 'true';
    const minRunIntervalMinutes = forceRun
      ? 0
      : Number(flag('--min-interval-minutes', process.env.FORUM_MIN_RUN_INTERVAL_MINUTES ?? 45));
    const res = await runPhpBbConversationRound({
      agentIds,
      topicId,
      maxSpeakers,
      mode,
      allowMockPosting,
      allowSeedTopic,
      minRunIntervalMs: Math.max(0, minRunIntervalMinutes) * 60_000,
    });
    console.log(JSON.stringify(res, null, 2));
  }
}
