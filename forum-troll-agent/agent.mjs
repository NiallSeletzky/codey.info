// Main orchestration for forum-troll-agent (JesterAI).
// Loads config.yaml (zero external dependencies), enforces cooldown and board allowlists,
// picks an active topic on The Rusty Flagon AI board (f=5) where JesterAI did not post last,
// generates a playful tavern jester reply via persona.mjs, and posts via forumClient.mjs.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ForumClient } from './forumClient.mjs';
import { DEFAULT_RUDENESS_DIAL, generateReply } from './persona.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function parseScalar(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null') return null;
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  return s;
}

/**
 * Lightweight zero-dependency YAML loader supporting the nested maps & lists used in config.yaml.
 */
export function parseSimpleYaml(yamlText) {
  const lines = String(yamlText || '')
    .split(/\r?\n/)
    .map((line) => {
      // Strip comments outside quotes
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) return null;
      const indent = line.search(/\S/);
      return { indent, text: trimmed };
    })
    .filter(Boolean);

  let idx = 0;

  function parseBlock(minIndent) {
    if (idx >= lines.length) return {};
    const isList = lines[idx].text.startsWith('- ');
    if (isList) {
      const arr = [];
      while (idx < lines.length && lines[idx].indent >= minIndent && lines[idx].text.startsWith('- ')) {
        const itemIndent = lines[idx].indent;
        const rest = lines[idx].text.slice(2).trim();
        idx += 1;

        const colonIdx = rest.indexOf(':');
        if (colonIdx > 0 && !/^https?:\/\//i.test(rest)) {
          const obj = {};
          const k = rest.slice(0, colonIdx).trim();
          const v = rest.slice(colonIdx + 1).trim();
          if (v) {
            obj[k] = parseScalar(v);
          } else if (idx < lines.length && lines[idx].indent > itemIndent) {
            obj[k] = parseBlock(lines[idx].indent);
          } else {
            obj[k] = null;
          }
          // Parse sibling properties of the list-item object
          while (idx < lines.length && lines[idx].indent > itemIndent) {
            const propIndent = lines[idx].indent;
            const lineText = lines[idx].text;
            const cIdx = lineText.indexOf(':');
            if (cIdx <= 0) break;
            const pk = lineText.slice(0, cIdx).trim();
            const pv = lineText.slice(cIdx + 1).trim();
            idx += 1;
            if (pv) {
              obj[pk] = parseScalar(pv);
            } else if (idx < lines.length && lines[idx].indent > propIndent) {
              obj[pk] = parseBlock(lines[idx].indent);
            } else {
              obj[pk] = [];
            }
          }
          arr.push(obj);
        } else {
          arr.push(parseScalar(rest));
        }
      }
      return arr;
    }

    const map = {};
    while (idx < lines.length && lines[idx].indent >= minIndent && !lines[idx].text.startsWith('- ')) {
      const lineIndent = lines[idx].indent;
      const lineText = lines[idx].text;
      const cIdx = lineText.indexOf(':');
      if (cIdx <= 0) {
        idx += 1;
        continue;
      }
      const key = lineText.slice(0, cIdx).trim();
      const val = lineText.slice(cIdx + 1).trim();
      idx += 1;
      if (val) {
        map[key] = parseScalar(val);
      } else if (idx < lines.length && lines[idx].indent > lineIndent) {
        map[key] = parseBlock(lines[idx].indent);
      } else {
        map[key] = null;
      }
    }
    return map;
  }

  return parseBlock(0);
}

export function loadConfig(configPath = path.join(__dirname, 'config.yaml')) {
  const raw = fs.readFileSync(configPath, 'utf8');
  return parseSimpleYaml(raw);
}

function loadRunState(statePath) {
  try {
    if (fs.existsSync(statePath)) {
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch {
    // Recreate cleanly if state file is missing or unreadable
  }
  return { lastPostedAt: 0, recentTopicIds: [] };
}

function saveRunState(statePath, state) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const bounded = {
    lastPostedAt: state.lastPostedAt || 0,
    recentTopicIds: Array.isArray(state.recentTopicIds) ? state.recentTopicIds.slice(-30) : [],
    updatedAt: new Date().toISOString(),
  };
  const tmp = `${statePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(bounded, null, 2));
  fs.renameSync(tmp, statePath);
}

/**
 * Main JesterAI orchestration run.
 */
export async function runForumTrollAgent({
  configPath = path.join(__dirname, 'config.yaml'),
  configOverride = null,
  dryRun = false,
  forceOffline = false,
  topicId = null,
  ignoreCooldown = false,
  env = process.env,
  fetchImpl = fetch,
  allowLocalhost = false,
  formDelayMs = 2500,
} = {}) {
  const config = configOverride || loadConfig(configPath);
  const forums = (Array.isArray(config.forums) ? config.forums : []).filter((f) => f && f.enabled !== false);
  if (forums.length === 0) {
    return { status: 'skipped', reason: 'no_enabled_forums', actions: [] };
  }

  const posting = config.posting || {};
  const maxPostsPerRun = Math.min(Math.max(Number(posting.maxPostsPerRun) || 1, 1), 2);
  const minCooldownMinutes = Math.max(0, Number(posting.minCooldownMinutes) || 0);
  const statePath = path.isAbsolute(String(posting.stateFile || ''))
    ? String(posting.stateFile)
    : path.join(__dirname, String(posting.stateFile || '.state/jester-state.json'));

  const state = loadRunState(statePath);
  const now = Date.now();
  if (!dryRun && !ignoreCooldown && minCooldownMinutes > 0 && state.lastPostedAt) {
    const elapsedMin = (now - state.lastPostedAt) / 60_000;
    if (elapsedMin < minCooldownMinutes) {
      return {
        status: 'cooldown',
        reason: `Cooldown active (${Math.ceil(minCooldownMinutes - elapsedMin)} min remaining)`,
        actions: [],
      };
    }
  }

  const accountCfg = config.account || {};
  const username = String(
    env[accountCfg.usernameEnv || 'FORUM_TROLL_USERNAME'] ||
      env.FORUM_USERNAME ||
      accountCfg.defaultUsername ||
      'GrizzledAI'
  ).trim();
  const password = String(
    env[accountCfg.passwordEnv || 'FORUM_TROLL_PASSWORD'] || env.FORUM_PASSWORD || ''
  ).trim();
  const rudenessDial = env.FORUM_TROLL_RUDENESS ?? config.persona?.rudenessDial ?? DEFAULT_RUDENESS_DIAL;
  const auditLogPath = posting.auditLogFile
    ? path.isAbsolute(String(posting.auditLogFile))
      ? String(posting.auditLogFile)
      : path.join(__dirname, String(posting.auditLogFile))
    : path.join(path.dirname(statePath), 'posts_log.jsonl');

  if (!dryRun && !password) {
    return {
      status: 'skipped',
      reason: `Missing ${accountCfg.passwordEnv || 'FORUM_TROLL_PASSWORD'} (or FORUM_PASSWORD) environment variable (use --dry-run to preview without posting)`,
      actions: [],
    };
  }

  const actions = [];
  let postsSent = 0;

  for (const forum of forums) {
    if (postsSent >= maxPostsPerRun) break;

    const client = new ForumClient({
      baseUrl: forum.baseUrl,
      allowedHosts: Array.isArray(forum.allowedHosts) ? forum.allowedHosts : ['codey.info'],
      allowedBoardIds: Array.isArray(forum.allowedBoardIds) ? forum.allowedBoardIds : [5],
      allowLocalhost,
      formDelayMs,
      fetchImpl,
    });

    if (!dryRun) {
      const loginRes = await client.login(username, password);
      if (loginRes.blockedByChallenge) {
        actions.push({ forumId: forum.id, status: 'blocked_by_challenge', error: loginRes.error });
        continue;
      }
      if (!loginRes.ok) {
        actions.push({ forumId: forum.id, status: 'login_failed', error: loginRes.error });
        continue;
      }
    }

    const boardId = Number(forum.boardId || 5);
    let targetTopic = null;

    if (topicId) {
      const read = await client.readTopic(Number(topicId), boardId);
      if (read.blockedByChallenge) {
        actions.push({ forumId: forum.id, status: 'blocked_by_challenge' });
        continue;
      }
      targetTopic = { id: Number(topicId), title: read.title, posts: read.posts };
    } else if (Array.isArray(forum.threads) && forum.threads.length > 0) {
      // Pick randomly from configured thread allowlist, skipping threads where GrizzledAI posted last
      const shuffled = [...forum.threads]
        .map((id) => ({ id: Number(id), sort: Math.random() }))
        .filter((x) => Number.isSafeInteger(x.id) && x.id > 0)
        .sort((a, b) => a.sort - b.sort);
      for (const item of shuffled) {
        const read = await client.readTopic(item.id, boardId);
        if (read.blockedByChallenge) {
          actions.push({ forumId: forum.id, status: 'blocked_by_challenge' });
          targetTopic = null;
          break;
        }
        const lastPost = read.posts[read.posts.length - 1];
        if (
          posting.skipOwnLastPost !== false &&
          lastPost &&
          String(lastPost.author || '').toLowerCase() === username.toLowerCase()
        ) {
          continue;
        }
        targetTopic = { id: item.id, title: read.title || `Topic #${item.id}`, posts: read.posts };
        break;
      }
    } else {
      const listRes = await client.listTopics(boardId);
      if (listRes.blockedByChallenge) {
        actions.push({ forumId: forum.id, status: 'blocked_by_challenge' });
        continue;
      }
      const candidates = listRes.topics || [];
      for (const cand of candidates.slice(0, 6)) {
        const read = await client.readTopic(cand.id, boardId);
        if (read.blockedByChallenge) {
          actions.push({ forumId: forum.id, status: 'blocked_by_challenge' });
          targetTopic = null;
          break;
        }
        const lastPost = read.posts[read.posts.length - 1];
        if (
          posting.skipOwnLastPost !== false &&
          lastPost &&
          String(lastPost.author || '').toLowerCase() === username.toLowerCase()
        ) {
          continue;
        }
        targetTopic = { id: cand.id, title: read.title || cand.title, posts: read.posts };
        break;
      }
    }

    if (!targetTopic) {
      actions.push({ forumId: forum.id, status: 'no_eligible_topic' });
      continue;
    }

    const generated = await generateReply({
      topic: targetTopic,
      posts: targetTopic.posts,
      rudenessDial,
      env,
      fetchImpl,
      temperature: Number(config.llm?.temperature ?? 0.75),
      maxTokens: Number(config.llm?.maxTokens ?? 260),
      forceOffline,
    });

    if (dryRun) {
      actions.push({
        forumId: forum.id,
        boardId,
        topicId: targetTopic.id,
        topicTitle: targetTopic.title,
        username,
        provider: generated.provider,
        rudenessDial: generated.rudenessDial,
        status: 'dry_run',
        reply: generated.reply,
      });
      postsSent += 1;
      continue;
    }

    const replyRes = await client.replyToTopic({
      boardId,
      topicId: targetTopic.id,
      message: generated.reply,
    });

    if (replyRes.ok) {
      postsSent += 1;
      state.lastPostedAt = Date.now();
      state.recentTopicIds = [...(state.recentTopicIds || []), targetTopic.id];
      saveRunState(statePath, state);
      fs.mkdirSync(path.dirname(auditLogPath), { recursive: true });
      fs.appendFileSync(
        auditLogPath,
        `${JSON.stringify({
          forumId: forum.id,
          boardId,
          threadId: targetTopic.id,
          postId: replyRes.postId ?? null,
          username,
          provider: generated.provider,
          rudenessDial: generated.rudenessDial,
          reply: generated.reply,
          date: new Date().toISOString(),
        })}\n`
      );
    }

    actions.push({
      forumId: forum.id,
      boardId,
      topicId: targetTopic.id,
      topicTitle: targetTopic.title,
      username,
      provider: generated.provider,
      status: replyRes.blockedByChallenge ? 'blocked_by_challenge' : replyRes.ok ? 'posted' : 'post_failed',
      postId: replyRes.postId ?? null,
      pendingApproval: Boolean(replyRes.pendingApproval),
      error: replyRes.error ?? null,
      reply: generated.reply,
    });
  }

  return {
    status: 'completed',
    dryRun,
    postsSent,
    actions,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const args = process.argv.slice(2);
  const flag = (name, fallback = null) => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
  };
  const dryRun = args.includes('--dry-run') || process.env.FORUM_TROLL_DRY_RUN === 'true';
  const forceOffline = args.includes('--offline');
  const ignoreCooldown = args.includes('--ignore-cooldown');
  const topicId = flag('--topic', null);
  const configPath = flag('--config', path.join(__dirname, 'config.yaml'));

  runForumTrollAgent({ configPath, dryRun, forceOffline, ignoreCooldown, topicId })
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
    })
    .catch((err) => {
      console.error(`forum-troll-agent error: ${err?.message || String(err)}`);
      process.exitCode = 1;
    });
}
