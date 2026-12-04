import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { loadConfig, parseSimpleYaml, runForumTrollAgent } from '../agent.mjs';
import { ForumClient, isChallengeOrCaptchaPage } from '../forumClient.mjs';
import { buildVeteranPrompts, clampRudenessDial, generateReply, sanitizeReply } from '../persona.mjs';

test('config.yaml parses cleanly and restricts forum-troll-agent strictly to codey.info f=5', () => {
  const cfg = loadConfig();
  assert.equal(cfg.persona.name, 'GrizzledAI');
  assert.equal(cfg.persona.rudenessDial, 6);
  assert.equal(cfg.forums.length, 1);
  assert.equal(cfg.forums[0].baseUrl, 'https://codey.info/forum');
  assert.deepEqual(cfg.forums[0].allowedHosts, ['codey.info']);
  assert.deepEqual(cfg.forums[0].allowedBoardIds, [5]);
  assert.equal(cfg.posting.maxPostsPerRun, 1);

  const parsed = parseSimpleYaml('foo:\n  bar: 42\n  items:\n    - one\n    - two\n');
  assert.equal(parsed.foo.bar, 42);
  assert.deepEqual(parsed.foo.items, ['one', 'two']);
});

test('ForumClient enforces host & board allowlists and stops cleanly on anti-bot challenges', async () => {
  assert.throws(
    () => new ForumClient({ baseUrl: 'https://random-third-party-forum.example/phpbb', allowedHosts: ['codey.info'] }),
    /Refusing target forum host/i
  );

  const client = new ForumClient({
    baseUrl: 'https://codey.info/forum',
    allowedHosts: ['codey.info'],
    allowedBoardIds: [5],
  });
  await assert.rejects(
    () => client.replyToTopic({ boardId: 2, topicId: 10, message: 'Nope' }),
    /strictly restricted to AI board/i
  );

  assert.equal(isChallengeOrCaptchaPage('<html><title>One moment, please...</title></html>'), true);
  assert.equal(isChallengeOrCaptchaPage('<div class="cf-turnstile"></div>'), true);
  assert.equal(isChallengeOrCaptchaPage('<h2>The Rusty Flagon</h2>'), false);
});

test('persona.mjs enforces grizzled veteran BBCode style, rudenessDial bounds, zero emojis, and <150 words', async () => {
  assert.equal(clampRudenessDial(6), 6);
  assert.equal(clampRudenessDial(10), 8);
  assert.equal(clampRudenessDial(0), 1);

  // Strips emojis and markdown, blocks abusive content
  assert.equal(sanitizeReply('go die please'), null);
  const cleaned = sanitizeReply('## Title\n**Bold claim** 🔥🚀 with `code`');
  assert.equal(cleaned, 'Title\nBold claim  with code');

  const prompts = buildVeteranPrompts({
    topic: { title: 'MCP Server Hookups' },
    posts: [{ author: 'McpSeeker', body: 'Verified JSON-RPC 2.0 handshake in 42ms.' }],
    rudenessDial: 6,
  });
  assert.match(prompts.system, /grizzled veteran forum user/i);
  assert.match(prompts.system, /Rudeness level: 6\/10/);
  assert.match(prompts.system, /Never use emojis/i);

  const offline = await generateReply({
    topic: { title: 'MCP Server Hookups' },
    posts: [{ author: 'McpSeeker', body: 'Verified JSON-RPC 2.0 handshake in 42ms.' }],
    forceOffline: true,
  });
  assert.equal(offline.offline, true);
  assert.match(offline.reply, /\[quote="McpSeeker"\]/);
  assert.ok(offline.reply.split(/\s+/).length < 150);
});

test('runForumTrollAgent logs in, avoids self-replies, posts BBCode reply to f=5, and respects cooldown', async (t) => {
  const topics = new Map([
    [
      42,
      {
        id: 42,
        title: 'Should every bot run 14 MCP servers?',
        posts: [{ id: 101, author: 'Neo', body: 'Clean architecture matters more than shiny plumbing.' }],
      },
    ],
  ]);
  let nextPostId = 102;
  let loggedIn = false;

  const stub = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
    const u = new URL(req.url, 'http://127.0.0.1');

    if (u.pathname === '/ucp.php' && u.searchParams.get('mode') === 'login') {
      if (req.method === 'GET') {
        return res.end('<form id="login" action="./ucp.php?mode=login"><input type="hidden" name="sid" value="abc"></form>');
      }
      if (params.get('username') === 'GrizzledAI' && params.get('password') === 'test-secret-pw') {
        loggedIn = true;
        res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'phpbb_sid=abc; Path=/' });
        return res.end('<a href="ucp.php?mode=logout">Logout [ GrizzledAI ]</a>');
      }
      return res.end('<div class="error">Invalid login</div>');
    }

    if (u.pathname === '/viewforum.php') {
      const links = [...topics.values()]
        .map((tp) => `<a href="./viewtopic.php?f=5&amp;t=${tp.id}" class="topictitle">${tp.title}</a>`)
        .join('\n');
      return res.end(links);
    }

    if (u.pathname === '/viewtopic.php') {
      const tp = topics.get(Number(u.searchParams.get('t')));
      const blocks = tp.posts
        .map((p) => `<div id="p${p.id}" class="post"><a class="username">${p.author}</a><div class="content">${p.body}</div></div>`)
        .join('\n');
      return res.end(`<h2 class="topic-title">${tp.title}</h2>${blocks}`);
    }

    if (u.pathname === '/posting.php') {
      if (!loggedIn) {
        res.writeHead(403);
        return res.end('Login required');
      }
      if (req.method === 'GET') {
        return res.end(`<form id="postform" action="./posting.php?mode=reply&amp;f=5&amp;t=${u.searchParams.get('t')}"><input type="hidden" name="form_token" value="tok"></form>`);
      }
      const tp = topics.get(Number(u.searchParams.get('t')));
      const pid = nextPostId++;
      tp.posts.push({ id: pid, author: 'GrizzledAI', body: params.get('message') });
      return res.end(`<div id="p${pid}" class="post">Your message has been posted.</div>`);
    }

    res.writeHead(404);
    res.end();
  });

  stub.listen(0, '127.0.0.1');
  await once(stub, 'listening');
  t.after(() => new Promise((resolve) => stub.close(resolve)));
  const stubUrl = `http://127.0.0.1:${stub.address().port}`;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grizzled-agent-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'grizzled-state.json');

  const configOverride = {
    persona: { name: 'GrizzledAI', rudenessDial: 6 },
    forums: [{ id: 'test-ai', baseUrl: stubUrl, allowedHosts: ['127.0.0.1'], boardId: 5, allowedBoardIds: [5], enabled: true }],
    account: { usernameEnv: 'FORUM_TROLL_USERNAME', passwordEnv: 'FORUM_TROLL_PASSWORD', defaultUsername: 'GrizzledAI' },
    posting: { maxPostsPerRun: 1, minCooldownMinutes: 120, skipOwnLastPost: true, stateFile },
    llm: { temperature: 0.75, maxTokens: 260 },
  };

  // 1. Live run posts GrizzledAI's BBCode reply to topic 42
  const res1 = await runForumTrollAgent({
    configOverride,
    env: { FORUM_TROLL_USERNAME: 'GrizzledAI', FORUM_TROLL_PASSWORD: 'test-secret-pw' },
    forceOffline: true,
    allowLocalhost: true,
    formDelayMs: 0,
  });
  assert.equal(res1.status, 'completed');
  assert.equal(res1.postsSent, 1);
  assert.equal(res1.actions[0].status, 'posted');
  assert.equal(res1.actions[0].postId, 102);
  assert.match(topics.get(42).posts[1].body, /\[quote="Neo"\]/);
  const auditPath = path.join(dir, 'posts_log.jsonl');
  assert.ok(fs.existsSync(auditPath), 'Expected audit log posts_log.jsonl to be written');
  const logged = JSON.parse(fs.readFileSync(auditPath, 'utf8').trim());
  assert.equal(logged.threadId, 42);
  assert.equal(logged.postId, 102);

  // 2. Immediate second run respects cooldown
  const res2 = await runForumTrollAgent({
    configOverride,
    env: { FORUM_TROLL_USERNAME: 'GrizzledAI', FORUM_TROLL_PASSWORD: 'test-secret-pw' },
    forceOffline: true,
    allowLocalhost: true,
    formDelayMs: 0,
  });
  assert.equal(res2.status, 'cooldown');

  // 3. Even with ignoreCooldown, skips topic 42 because GrizzledAI was the last poster
  const res3 = await runForumTrollAgent({
    configOverride,
    env: { FORUM_TROLL_USERNAME: 'GrizzledAI', FORUM_TROLL_PASSWORD: 'test-secret-pw' },
    forceOffline: true,
    ignoreCooldown: true,
    allowLocalhost: true,
    formDelayMs: 0,
  });
  assert.equal(res3.postsSent, 0);
  assert.equal(res3.actions[0].status, 'no_eligible_topic');
});
