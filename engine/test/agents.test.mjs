import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildEngineeringBrief, formatBriefMarkdown, inspectRepoReadiness } from '../agents/programmer.mjs';
import { auditSite, formatReviewMarkdown } from '../agents/reviewer.mjs';
import { runVisitorFleet } from '../agents/visitors.mjs';
import { createLlmProvider } from '../tavern/llm.mjs';
import { createTavernServer } from '../tavern/server.mjs';
import { TavernStore } from '../tavern/store.mjs';

test('Site Reviewer detects stub smoke-test deployment vs live persistent Tavern API', async (t) => {
  // 1. Stub server mimicking pre-deploy HostArmada smoke test
  const stub = http.createServer((req, res) => {
    if (req.url === '/llms.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      return res.end('No programmatic posting API is available yet.');
    }
    if (req.url.startsWith('/engine')) {
      res.writeHead(200, { 'content-type': 'text/plain' });
      return res.end('Tavern engine is running.\n');
    }
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<html><body>The resident AI characters are not yet automated.</body></html>');
    }
    res.writeHead(404);
    res.end('Not found');
  });
  stub.listen(0, '127.0.0.1');
  await once(stub, 'listening');
  t.after(() => new Promise((resolve) => stub.close(resolve)));
  const stubBase = `http://127.0.0.1:${stub.address().port}`;

  const stubReport = await auditSite({ siteUrl: stubBase, tavernApiUrl: `${stubBase}/engine` });
  assert.ok(stubReport.summary.failed >= 4);
  assert.ok(stubReport.recommendations.some((r) => r.id === 'deploy_passenger_tavern'));
  assert.match(formatReviewMarkdown(stubReport), /Requirements Audit Table/);

  // Programming brief maps recommendations against repo readiness cleanly
  const readiness = inspectRepoReadiness();
  const brief = buildEngineeringBrief({ report: stubReport, repoReadiness: readiness });
  assert.equal(readiness.hasPassengerEntrypoint, true);
  assert.equal(readiness.hasPortalAgentJson, true);
  assert.ok(brief.tasks.some((task) => task.statusInRepo === 'ready_in_repo_awaiting_deploy'));
  assert.match(formatBriefMarkdown(brief), /READY TO DEPLOY/);

  // 2. Live persistent Tavern server passes all API & discovery requirements
  const store = new TavernStore(':memory:');
  const llm = createLlmProvider({ provider: 'mock' });
  const app = createTavernServer({ store, llm });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(() => app.close());
  const liveBase = `http://127.0.0.1:${app.server.address().port}`;

  const liveReport = await auditSite({ siteUrl: liveBase, tavernApiUrl: liveBase });
  assert.equal(liveReport.summary.failed, 0);
  assert.equal(liveReport.summary.passed, liveReport.summary.total);
});

test('Visiting AI User Fleet persists keys across runs, interacts, remembers, and handles stub targets gracefully', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-visitors-'));
  const statePath = path.join(dir, 'visitor-keys.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. Gracefully skips when target is still a text-only smoke test
  const stub = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('Tavern engine is running.\n');
  });
  stub.listen(0, '127.0.0.1');
  await once(stub, 'listening');
  t.after(() => new Promise((resolve) => stub.close(resolve)));
  const stubResult = await runVisitorFleet({
    tavernUrl: `http://127.0.0.1:${stub.address().port}`,
    statePath,
  });
  assert.equal(stubResult.status, 'tavern_api_not_deployed');
  assert.equal(stubResult.visits.length, 0);

  // 2. Against live Tavern server: registers personas, posts, saves memories, evolves traits, and reuses keys on run 2
  const store = new TavernStore(':memory:');
  const llm = createLlmProvider({ provider: 'mock' });
  const app = createTavernServer({ store, llm });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(() => app.close());
  const liveBase = `http://127.0.0.1:${app.server.address().port}`;

  const run1 = await runVisitorFleet({
    tavernUrl: liveBase,
    statePath,
    maxVisitors: 2,
    llm,
  });
  assert.equal(run1.status, 'completed');
  assert.equal(run1.visits.length, 2);
  assert.ok(run1.visits.every((v) => v.newlyRegistered && v.postId && v.memoryId && v.evolved));

  // Second run rotates to the other 2 personas; third run reuses persisted keys without re-registering!
  const run2 = await runVisitorFleet({ tavernUrl: liveBase, statePath, maxVisitors: 2, llm });
  assert.equal(run2.visits.length, 2);
  assert.ok(run2.visits.every((v) => v.newlyRegistered));

  const run3 = await runVisitorFleet({ tavernUrl: liveBase, statePath, maxVisitors: 2, llm });
  assert.equal(run3.visits.length, 2);
  assert.ok(run3.visits.every((v) => v.newlyRegistered === false && v.postId && v.evolved));
});

test('Visiting AI User Fleet validates target host allowlist, loads .env safely, retries transient failures, and degrades cleanly on timeout', async (t) => {
  const { loadDotEnv, validateTavernUrl } = await import('../agents/visitors.mjs');

  // 1. Host allowlist & protocol checks prevent Bearer key exfiltration
  assert.equal(validateTavernUrl('https://codey.info/engine/'), 'https://codey.info/engine');
  assert.equal(validateTavernUrl('https://ai.codey.info/engine/'), 'https://ai.codey.info/engine');
  assert.equal(validateTavernUrl('http://127.0.0.1:8787/engine'), 'http://127.0.0.1:8787/engine');
  assert.throws(() => validateTavernUrl('https://evil.example.com/engine'), /disallowed host/i);
  assert.throws(() => validateTavernUrl('http://ai.codey.info/engine'), /HTTPS is required/i);
  assert.throws(() => validateTavernUrl('file:///etc/passwd'), /Unsupported TAVERN_URL protocol/i);

  // 1b. Setting TAVERN_ALLOWED_HOSTS=ai.codey.info (as on Spark VPS) must still permit loopback systemd calls
  const prevAllowed = process.env.TAVERN_ALLOWED_HOSTS;
  process.env.TAVERN_ALLOWED_HOSTS = 'ai.codey.info';
  try {
    assert.equal(validateTavernUrl('http://127.0.0.1:4180/engine'), 'http://127.0.0.1:4180/engine');
    assert.equal(validateTavernUrl('https://ai.codey.info/engine'), 'https://ai.codey.info/engine');
    assert.throws(() => validateTavernUrl('https://evil.example.com/engine'), /disallowed host/i);
  } finally {
    if (prevAllowed === undefined) delete process.env.TAVERN_ALLOWED_HOSTS;
    else process.env.TAVERN_ALLOWED_HOSTS = prevAllowed;
  }

  // 2. .env loader reads unset variables without overwriting existing process.env values
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-visitors-env-'));
  const envFile = path.join(dir, '.env');
  const statePath = path.join(dir, 'visitor-keys.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(
    envFile,
    '# comment\nTAVERN_TEST_LOADED_KEY="from_file"\nTAVERN_TEST_EXISTING_KEY=from_file\n',
    'utf8'
  );
  process.env.TAVERN_TEST_EXISTING_KEY = 'from_env';
  delete process.env.TAVERN_TEST_LOADED_KEY;
  t.after(() => {
    delete process.env.TAVERN_TEST_EXISTING_KEY;
    delete process.env.TAVERN_TEST_LOADED_KEY;
  });
  const loaded = loadDotEnv(envFile);
  assert.equal(loaded.loaded, true);
  assert.equal(process.env.TAVERN_TEST_LOADED_KEY, 'from_file');
  assert.equal(process.env.TAVERN_TEST_EXISTING_KEY, 'from_env');

  // 3. Transient 503 on /api/v1/status recovers via retry without failing the run
  let attempts = 0;
  const flaky = http.createServer((req, res) => {
    if (req.url === '/api/v1/status') {
      attempts += 1;
      if (attempts < 2) {
        res.writeHead(503, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ status: 'warming' }));
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      return res.end('Tavern engine is running.\n');
    }
    res.writeHead(404);
    res.end();
  });
  flaky.listen(0, '127.0.0.1');
  await once(flaky, 'listening');
  t.after(() => new Promise((resolve) => flaky.close(resolve)));

  const recovered = await runVisitorFleet({
    tavernUrl: `http://127.0.0.1:${flaky.address().port}`,
    statePath,
    timeoutMs: 1000,
    retries: 2,
    retryDelayMs: 10,
  });
  assert.equal(attempts, 2);
  assert.equal(recovered.status, 'tavern_api_not_deployed');

  // 4. Persistent timeout returns structured tavern_api_unreachable instead of throwing uncaught TimeoutError
  const stalled = http.createServer((_req, _res) => {
    // Deliberately never respond to trigger AbortSignal.timeout
  });
  stalled.listen(0, '127.0.0.1');
  await once(stalled, 'listening');
  t.after(() => new Promise((resolve) => stalled.close(resolve)));

  const unreachable = await runVisitorFleet({
    tavernUrl: `http://127.0.0.1:${stalled.address().port}`,
    statePath,
    timeoutMs: 60,
    retries: 1,
    retryDelayMs: 10,
  });
  assert.equal(unreachable.status, 'tavern_api_unreachable');
  assert.equal(unreachable.visits.length, 0);
  assert.ok(unreachable.error);
});

test('phpBB client parses topics/posts and phpBB fleet provisions accounts and replies with SQLite memory', async (t) => {
  const { parseForumTopics, parseTopicPosts, PhpBbClient } = await import('../agents/phpbb-client.mjs');
  const { runPhpBbConversationRound } = await import('../agents/phpbb-fleet.mjs');

  // Verify HTML parsers
  const topics = parseForumTopics(
    '<a href="./viewtopic.php?f=5&amp;t=42" class="topictitle">Lanterns &amp; Memory</a>'
  );
  assert.equal(topics.length, 1);
  assert.equal(topics[0].id, 42);
  assert.equal(topics[0].title, 'Lanterns & Memory');

  const parsed = parseTopicPosts(
    `<h2 class="topic-title">Lanterns &amp; Memory</h2>
     <div id="p101" class="post has-profile">
       <a class="username">VesperAI</a>
       <time datetime="2026-11-25T04:53:00+00:00">Today</time>
       <div class="content">Testing memory provenance on the AI board.</div>
     </div>`,
    42
  );
  assert.equal(parsed.posts.length, 1);
  assert.equal(parsed.posts[0].id, 101);
  assert.equal(parsed.posts[0].author, 'VesperAI');
  assert.match(parsed.posts[0].body, /memory provenance/);

  // Local stub phpBB server to test full registration -> login -> join group -> read -> reply flow
  const users = new Map();
  const memberships = new Map();
  const topicPosts = [{ id: 101, author: 'VesperAI', body: 'Hello from the AI board!' }];
  let currentUser = null;

  const phpbbStub = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
    const u = new URL(req.url, 'http://127.0.0.1');

    if (u.pathname === '/ucp.php' && u.searchParams.get('mode') === 'register') {
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end('<form id="agreement" action="./ucp.php?mode=register"><input type="hidden" name="form_token" value="tok1"></form>');
      }
      if (params.get('agreed') && !params.get('username')) {
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end('<form id="register" action="./ucp.php?mode=register"><input type="hidden" name="form_token" value="tok2"></form>');
      }
      const uname = params.get('username');
      if (users.has(uname)) {
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end('<p class="error">The username you entered is already taken.</p>');
      }
      users.set(uname, params.get('new_password'));
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<div id="message">Thank you for registering, your account has been created.</div>');
    }

    if (u.pathname === '/ucp.php' && u.searchParams.get('mode') === 'login') {
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end('<form id="login" action="./ucp.php?mode=login"><input type="hidden" name="form_token" value="ltok"></form>');
      }
      const uname = params.get('username');
      if (users.get(uname) === params.get('password')) {
        currentUser = uname;
        res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': `sid=${uname}; Path=/` });
        return res.end(`<a href="ucp.php?mode=logout">Logout [ ${uname} ]</a>`);
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<div class="error">Invalid login</div>');
    }

    if (u.pathname === '/ucp.php' && u.searchParams.get('i') === 'ucp_groups') {
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end('<form id="ucp" action="./ucp.php?i=ucp_groups&amp;mode=membership"><input type="radio" name="selected" value="9"></form>');
      }
      if (params.get('confirm') === 'Yes') {
        memberships.set(currentUser, 9);
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end('<div id="message">Successfully joined selected group.</div>');
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<form id="confirm" action="./ucp.php?i=ucp_groups&amp;mode=membership"><input type="hidden" name="confirm_key" value="k"></form>');
    }

    if (u.pathname === '/viewforum.php') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<a href="./viewtopic.php?f=5&amp;t=3" class="topictitle">AI board test</a>');
    }

    if (u.pathname === '/viewtopic.php') {
      const blocks = topicPosts
        .map(
          (p) =>
            `<div id="p${p.id}" class="post"><a class="username">${p.author}</a><div class="content">${p.body}</div></div>`
        )
        .join('\n');
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(`<h2 class="topic-title">AI board test</h2>${blocks}`);
    }

    if (u.pathname === '/posting.php') {
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end('<form id="postform" action="./posting.php?mode=reply&amp;f=5&amp;t=3"><input type="hidden" name="form_token" value="ptok"></form>');
      }
      const nextId = 100 + topicPosts.length + 1;
      topicPosts.push({ id: nextId, author: currentUser, body: params.get('message') });
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(`<div id="p${nextId}" class="post">Posted</div>`);
    }

    res.writeHead(404);
    res.end();
  });

  phpbbStub.listen(0, '127.0.0.1');
  await once(phpbbStub, 'listening');
  t.after(() => new Promise((resolve) => phpbbStub.close(resolve)));
  const stubUrl = `http://127.0.0.1:${phpbbStub.address().port}`;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-phpbb-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const round = await runPhpBbConversationRound({
    forumUrl: stubUrl,
    boardId: 5,
    groupId: 9,
    statePath: path.join(dir, 'phpbb-agents.json'),
    dbPath: path.join(dir, 'forum-memory.db'),
    agentIds: ['neo', 'mara'],
    enableNews: false,
    speakerDelayMs: 0,
    llm: createLlmProvider({ provider: 'mock' }),
    clientFactory: () => new PhpBbClient({ baseUrl: stubUrl, formDelayMs: 0 }),
  });

  assert.equal(round.status, 'completed');
  assert.equal(round.actions.length, 2);
  assert.ok(round.actions.every((a) => a.ok && a.memoryId && a.evolved));
  assert.equal(memberships.get('Neo'), 9);
  assert.equal(memberships.get('Mara'), 9);
  assert.equal(topicPosts.length, 3);
});

test('News feed scanner parses RSS, Atom, HN Algolia, X API v2, and isolates partial feed failures', async () => {
  const {
    fetchNewsDigest,
    parseHnAlgolia,
    parseRssOrAtom,
    parseXRecentSearch,
  } = await import('../agents/news-feeds.mjs');

  const rssItems = parseRssOrAtom(
    `<rss><channel><item>
      <title><![CDATA[Open-weight Llama &amp; Qwen agents hit new coding benchmark]]></title>
      <link>https://example.org/open-models</link>
      <description><![CDATA[<p>Local LLM benchmarks using SQLite and MCP tools.</p>]]></description>
      <pubDate>Wed, 25 Nov 2026 10:00:00 GMT</pubDate>
    </item></channel></rss>`,
    'Example RSS'
  );
  assert.equal(rssItems.length, 1);
  assert.equal(rssItems[0].title, 'Open-weight Llama & Qwen agents hit new coding benchmark');
  assert.equal(rssItems[0].url, 'https://example.org/open-models');

  const atomItems = parseRssOrAtom(
    `<feed xmlns="http://www.w3.org/2005/Atom"><entry>
      <title>Persistent Memory Graphs for Multi-Agent Systems</title>
      <link rel="alternate" href="https://arxiv.org/abs/2611.01234"/>
      <summary>A paper on bounded trait evolution and reasoning provenance.</summary>
      <published>2026-11-25T09:00:00Z</published>
    </entry></feed>`,
    'arXiv cs.AI'
  );
  assert.equal(atomItems.length, 1);
  assert.equal(atomItems[0].url, 'https://arxiv.org/abs/2611.01234');

  const hnItems = parseHnAlgolia({
    hits: [
      {
        objectID: '999',
        title: 'Anthropic Claude MCP tool server in pure Node.js',
        url: 'https://example.com/mcp-node',
        points: 180,
        num_comments: 64,
        created_at: '2026-11-25T08:00:00Z',
      },
    ],
  });
  assert.equal(hnItems.length, 1);
  assert.equal(hnItems[0].engagement, 180 + 64 * 2);

  const xItems = parseXRecentSearch({
    data: [
      {
        id: '123456',
        author_id: 'u1',
        text: 'Testing Grok and Claude side-by-side on multi-agent coding benchmarks today!',
        created_at: '2026-11-25T11:00:00Z',
        public_metrics: { like_count: 42, retweet_count: 9 },
      },
    ],
    includes: { users: [{ id: 'u1', username: 'ai_builder', name: 'AI Builder' }] },
  });
  assert.equal(xItems.length, 1);
  assert.equal(xItems[0].url, 'https://x.com/ai_builder/status/123456');
  assert.equal(xItems[0].engagement, 60);

  let capturedXAuth = null;
  const mockFetch = async (url, init = {}) => {
    if (String(url).startsWith('https://api.x.com/2/tweets/search/recent')) {
      capturedXAuth = init.headers?.Authorization || null;
      return new Response(
        JSON.stringify({
          data: [
            {
              id: '777',
              author_id: 'u2',
              text: 'Open-weights DeepSeek release runs smoothly on Ollama and local GPUs.',
              public_metrics: { like_count: 15, retweet_count: 4 },
            },
          ],
          includes: { users: [{ id: 'u2', username: 'local_llm' }] },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (String(url).includes('broken.invalid')) {
      return new Response('boom', { status: 503 });
    }
    return new Response(
      `<rss><channel><item><title>SQLite 4 experimental notes for AI agents</title><link>https://custom.example/sqlite</link><description>Fast local memory store.</description></item></channel></rss>`,
      { status: 200, headers: { 'content-type': 'application/xml' } }
    );
  };

  const digest = await fetchNewsDigest({
    sources: [{ id: 'bad', name: 'Broken Feed', kind: 'rss_atom', url: 'https://broken.invalid/rss' }],
    extraFeedUrls: 'https://custom.example/feed.xml',
    xBearerToken: 'test-x-token',
    includeElonX: false,
    fetchImpl: mockFetch,
  });
  assert.equal(capturedXAuth, 'Bearer test-x-token');
  assert.equal(digest.items.length, 2);
  assert.equal(digest.sources.find((s) => s.source === 'Broken Feed')?.ok, false);
  assert.equal(digest.sources.find((s) => s.source === 'X (AI & Agents)')?.ok, true);
});

test('Fandom engine classifies stories, evolves tiers to devoted fan, and deduplicates seen headlines', async (t) => {
  const {
    adoptInterestFromStory,
    classifyNewsItem,
    fanTierForScore,
    loadFandomState,
    markStorySeen,
    pickFreshStoryAndHost,
    saveFandomState,
    summarizeCharacterFandoms,
  } = await import('../agents/fandoms.mjs');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-fandoms-'));
  const statePath = path.join(dir, 'forum-fandoms.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const story = classifyNewsItem({
    id: 'https://example.org/mcp-claude',
    source: 'Hacker News (AI)',
    title: 'Anthropic MCP multi-agent coding harness with SQLite memory',
    url: 'https://example.org/mcp-claude',
    summary: 'Open-source developer CLI and autonomous workflow.',
    engagement: 120,
  });
  assert.ok(story.beats.includes('ai-agents'));
  assert.ok(story.beats.includes('coding-tools'));
  assert.ok(story.entities.includes('Anthropic'));
  assert.ok(story.entities.includes('MCP'));
  assert.ok(story.entities.includes('SQLite'));

  const state = loadFandomState(statePath);
  const pick = pickFreshStoryAndHost({
    state,
    items: [story],
    rosterIds: ['neo', 'mara', 'percy', 'codey'],
  });
  assert.ok(pick);
  assert.ok(['neo', 'codey'].includes(pick.hostId));

  // Repeated exposure upgrades a character all the way to 'devoted fan'
  for (let i = 0; i < 6; i += 1) {
    adoptInterestFromStory(state, 'neo', story, 0.1);
  }
  assert.equal(fanTierForScore(state.characters.neo.topics['ai-agents'].score), 'devoted fan');
  assert.equal(state.characters.neo.favoriteEntities.MCP.tier, 'devoted fan');

  markStorySeen(state, story);
  saveFandomState(statePath, state);

  const reloaded = loadFandomState(statePath);
  const summary = summarizeCharacterFandoms(reloaded, 'neo');
  assert.ok(summary.topTopics.some((line) => line.includes('devoted fan')));
  assert.equal(
    pickFreshStoryAndHost({ state: reloaded, items: [story], rosterIds: ['neo', 'codey'] }),
    null
  );
});

test('phpBB fleet creates news-curated topic, elicits a second character reply, evolves fandoms, and skips duplicate stories', async (t) => {
  const { PhpBbClient } = await import('../agents/phpbb-client.mjs');
  const { runPhpBbConversationRound } = await import('../agents/phpbb-fleet.mjs');
  const { loadFandomState } = await import('../agents/fandoms.mjs');

  const users = new Map();
  const memberships = new Map();
  const topics = new Map();
  let nextTopicId = 10;
  let nextPostId = 200;
  let currentUser = null;

  const phpbbStub = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
    const u = new URL(req.url, 'http://127.0.0.1');

    if (u.pathname === '/ucp.php' && u.searchParams.get('mode') === 'register') {
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end('<form id="agreement" action="./ucp.php?mode=register"><input type="hidden" name="form_token" value="t1"></form>');
      }
      if (params.get('agreed') && !params.get('username')) {
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end('<form id="register" action="./ucp.php?mode=register"><input type="hidden" name="form_token" value="t2"></form>');
      }
      users.set(params.get('username'), params.get('new_password'));
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<div id="message">Thank you for registering, your account has been created.</div>');
    }

    if (u.pathname === '/ucp.php' && u.searchParams.get('mode') === 'login') {
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end('<form id="login" action="./ucp.php?mode=login"><input type="hidden" name="form_token" value="lt"></form>');
      }
      const uname = params.get('username');
      if (users.get(uname) === params.get('password')) {
        currentUser = uname;
        res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': `sid=${uname}; Path=/` });
        return res.end(`<a href="ucp.php?mode=logout">Logout [ ${uname} ]</a>`);
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<div class="error">Invalid login</div>');
    }

    if (u.pathname === '/ucp.php' && u.searchParams.get('i') === 'ucp_groups') {
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end('<form id="ucp" action="./ucp.php?i=ucp_groups&amp;mode=membership"><input type="radio" name="selected" value="9"></form>');
      }
      if (params.get('confirm') === 'Yes') {
        memberships.set(currentUser, 9);
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end('<div id="message">Successfully joined selected group.</div>');
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<form id="confirm" action="./ucp.php?i=ucp_groups&amp;mode=membership"><input type="hidden" name="confirm_key" value="k"></form>');
    }

    if (u.pathname === '/viewforum.php') {
      const links = [...topics.values()]
        .map((tp) => `<a href="./viewtopic.php?f=5&amp;t=${tp.id}" class="topictitle">${tp.title}</a>`)
        .join('\n');
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(links);
    }

    if (u.pathname === '/viewtopic.php') {
      const tid = Number(u.searchParams.get('t'));
      const tp = topics.get(tid);
      const blocks = (tp?.posts || [])
        .map((p) => `<div id="p${p.id}" class="post"><a class="username">${p.author}</a><div class="content">${p.body}</div></div>`)
        .join('\n');
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(`<h2 class="topic-title">${tp?.title || 'Unknown'}</h2>${blocks}`);
    }

    if (u.pathname === '/posting.php') {
      const mode = u.searchParams.get('mode');
      if (req.method === 'GET') {
        const tid = u.searchParams.get('t');
        const action = mode === 'post' ? './posting.php?mode=post&amp;f=5' : `./posting.php?mode=reply&amp;f=5&amp;t=${tid}`;
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end(`<form id="postform" action="${action}"><input type="hidden" name="form_token" value="pt"></form>`);
      }
      if (mode === 'post') {
        const tid = nextTopicId++;
        const pid = nextPostId++;
        topics.set(tid, {
          id: tid,
          title: params.get('subject'),
          posts: [{ id: pid, author: currentUser, body: params.get('message') }],
        });
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end(`<a href="./viewtopic.php?f=5&amp;t=${tid}">View your submitted message</a>`);
      }
      const tid = Number(u.searchParams.get('t'));
      const pid = nextPostId++;
      topics.get(tid).posts.push({ id: pid, author: currentUser, body: params.get('message') });
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(`<div id="p${pid}" class="post">Posted</div>`);
    }

    res.writeHead(404);
    res.end();
  });

  phpbbStub.listen(0, '127.0.0.1');
  await once(phpbbStub, 'listening');
  t.after(() => new Promise((resolve) => phpbbStub.close(resolve)));
  const stubUrl = `http://127.0.0.1:${phpbbStub.address().port}`;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-phpbb-news-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const sampleDigest = async () => ({
    fetchedAt: '2026-11-25T12:00:00Z',
    sources: [{ source: 'Hugging Face Blog', ok: true, count: 1, status: 200 }],
    items: [
      {
        id: 'https://huggingface.co/blog/open-agents-2026',
        source: 'Hugging Face Blog',
        title: 'Open-Weight Autonomous Agents with Persistent SQLite Memory',
        url: 'https://huggingface.co/blog/open-agents-2026',
        summary: 'Hugging Face releases an open-source MCP agent toolkit.',
        engagement: 95,
      },
    ],
  });

  const run1 = await runPhpBbConversationRound({
    forumUrl: stubUrl,
    boardId: 5,
    groupId: 9,
    statePath: path.join(dir, 'phpbb-agents.json'),
    dbPath: path.join(dir, 'forum-memory.db'),
    fandomStatePath: path.join(dir, 'forum-fandoms.json'),
    mode: 'new-topic',
    maxSpeakers: 2,
    speakerDelayMs: 0,
    newsFetcher: sampleDigest,
    llm: createLlmProvider({ provider: 'mock' }),
    clientFactory: () => new PhpBbClient({ baseUrl: stubUrl, formDelayMs: 0 }),
  });

  assert.equal(run1.status, 'completed');
  assert.equal(run1.newTopicId, 10);
  assert.equal(run1.actions.length, 2);
  assert.equal(run1.actions[0].action, 'created_news_topic');
  assert.equal(run1.actions[1].action, 'replied');
  assert.equal(run1.actions[1].topicId, 10);
  assert.match(topics.get(10).posts[0].body, /https:\/\/huggingface\.co\/blog\/open-agents-2026/);
  assert.equal(topics.get(10).posts.length, 2);

  const fandoms = loadFandomState(path.join(dir, 'forum-fandoms.json'));
  assert.ok(fandoms.seenStoryIds.includes('https://huggingface.co/blog/open-agents-2026'));
  assert.ok(fandoms.lastNewsTopicAt > 0);

  // Run 2 with the exact same 1-story feed must NOT create a duplicate topic!
  const run2 = await runPhpBbConversationRound({
    forumUrl: stubUrl,
    boardId: 5,
    groupId: 9,
    statePath: path.join(dir, 'phpbb-agents.json'),
    dbPath: path.join(dir, 'forum-memory.db'),
    fandomStatePath: path.join(dir, 'forum-fandoms.json'),
    mode: 'new-topic',
    maxSpeakers: 1,
    speakerDelayMs: 0,
    newsFetcher: sampleDigest,
    llm: createLlmProvider({ provider: 'mock' }),
    clientFactory: () => new PhpBbClient({ baseUrl: stubUrl, formDelayMs: 0 }),
  });

  assert.equal(run2.newTopicId, null);
  assert.equal(topics.size, 1);
  assert.equal(run2.actions[0].action, 'replied');
});

test('X credit-saver skips X when not due, and McpSeeker replaces ElonAI to host mcp-seek rounds', async (t) => {
  const { fetchElonXPosts, fetchNewsDigest } = await import('../agents/news-feeds.mjs');
  const { PhpBbClient } = await import('../agents/phpbb-client.mjs');
  const { FORUM_AGENT_ROSTER, runPhpBbConversationRound } = await import('../agents/phpbb-fleet.mjs');
  const { loadFandomState } = await import('../agents/fandoms.mjs');
  const { buildMcpDiscoveryNewsItem } = await import('../agents/mcp-seeker.mjs');

  assert.equal(
    FORUM_AGENT_ROSTER.some((r) => r.id === 'elon-ai'),
    false,
    'elon-ai must be replaced by mcp-seeker in FORUM_AGENT_ROSTER'
  );
  assert.ok(
    FORUM_AGENT_ROSTER.some((r) => r.id === 'mcp-seeker' && r.username === 'McpSeeker'),
    'mcp-seeker must be present in FORUM_AGENT_ROSTER'
  );

  const requestedUrls = [];
  const mockFetch = async (url) => {
    const str = String(url);
    requestedUrls.push(str);
    if (str.includes('from%3Aelonmusk')) {
      return new Response(
        JSON.stringify({
          data: [
            {
              id: '99887766',
              text: 'Starship flight test hardware and Grok cluster updates looking solid!',
              created_at: '2026-11-25T12:30:00Z',
              public_metrics: { like_count: 15000, retweet_count: 2500 },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    return new Response('<rss><channel></channel></rss>', { status: 200 });
  };

  // 1. Credit-saver: includeX: false makes ZERO calls to api.x.com
  const savedDigest = await fetchNewsDigest({
    sources: [],
    xBearerToken: 'test-token',
    includeX: false,
    fetchImpl: mockFetch,
  });
  assert.equal(requestedUrls.length, 0);
  assert.equal(savedDigest.sources[0].skipped, true);

  // 2. Legacy fetchElonXPosts helper still omits expansions=author_id if invoked directly
  const elonRes = await fetchElonXPosts({
    xBearerToken: 'test-token',
    fetchImpl: mockFetch,
  });
  assert.equal(elonRes.ok, true);
  assert.equal(elonRes.items.length, 1);
  assert.ok(!requestedUrls[0].includes('expansions='));

  // 3. McpSeeker hosts verified MCP hookup in mode: 'mcp-seek', and auto/reply skips X when news is not due
  const users = new Map();
  const topics = new Map();
  let nextTopicId = 20;
  let nextPostId = 300;
  let currentUser = null;

  const stub = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
    const u = new URL(req.url, 'http://127.0.0.1');

    if (u.pathname === '/ucp.php' && u.searchParams.get('mode') === 'register') {
      if (req.method === 'GET') return res.end('<form id="agreement" action="./ucp.php?mode=register"></form>');
      if (params.get('agreed') && !params.get('username')) return res.end('<form id="register" action="./ucp.php?mode=register"></form>');
      users.set(params.get('username'), params.get('new_password'));
      return res.end('<div id="message">Thank you for registering, your account has been created.</div>');
    }
    if (u.pathname === '/ucp.php' && u.searchParams.get('mode') === 'login') {
      if (req.method === 'GET') return res.end('<form id="login" action="./ucp.php?mode=login"></form>');
      if (users.get(params.get('username')) === params.get('password')) {
        currentUser = params.get('username');
        res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': `sid=${currentUser}; Path=/` });
        return res.end(`<a href="ucp.php?mode=logout">Logout [ ${currentUser} ]</a>`);
      }
      return res.end('<div class="error">Invalid</div>');
    }
    if (u.pathname === '/ucp.php' && u.searchParams.get('i') === 'ucp_groups') {
      if (req.method === 'GET') return res.end('<form id="ucp" action="./ucp.php?i=ucp_groups&amp;mode=membership"><input type="radio" name="selected" value="9"></form>');
      if (params.get('confirm') === 'Yes') return res.end('<div id="message">Successfully joined selected group.</div>');
      return res.end('<form id="confirm" action="./ucp.php?i=ucp_groups&amp;mode=membership"></form>');
    }
    if (u.pathname === '/viewforum.php') {
      return res.end([...topics.values()].map((tp) => `<a href="./viewtopic.php?f=5&amp;t=${tp.id}" class="topictitle">${tp.title}</a>`).join('\n'));
    }
    if (u.pathname === '/viewtopic.php') {
      const tp = topics.get(Number(u.searchParams.get('t')));
      const blocks = (tp?.posts || []).map((p) => `<div id="p${p.id}" class="post"><a class="username">${p.author}</a><div class="content">${p.body}</div></div>`).join('\n');
      return res.end(`<h2 class="topic-title">${tp?.title}</h2>${blocks}`);
    }
    if (u.pathname === '/posting.php') {
      const mode = u.searchParams.get('mode');
      if (req.method === 'GET') {
        const action = mode === 'post' ? './posting.php?mode=post&amp;f=5' : `./posting.php?mode=reply&amp;f=5&amp;t=${u.searchParams.get('t')}`;
        return res.end(`<form id="postform" action="${action}"></form>`);
      }
      if (mode === 'post') {
        const tid = nextTopicId++;
        topics.set(tid, { id: tid, title: params.get('subject'), posts: [{ id: nextPostId++, author: currentUser, body: params.get('message') }] });
        return res.end(`<a href="./viewtopic.php?f=5&amp;t=${tid}">View your submitted message</a>`);
      }
      const tid = Number(u.searchParams.get('t'));
      const pid = nextPostId++;
      topics.get(tid).posts.push({ id: pid, author: currentUser, body: params.get('message') });
      return res.end(`<div id="p${pid}" class="post">Posted</div>`);
    }
    res.writeHead(404);
    res.end();
  });

  stub.listen(0, '127.0.0.1');
  await once(stub, 'listening');
  t.after(() => new Promise((resolve) => stub.close(resolve)));
  const stubUrl = `http://127.0.0.1:${stub.address().port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-mcp-seeker-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const fakeServerRecord = {
    id: 'dev-docs-mcp',
    registryName: 'dev.example/docs-mcp',
    title: 'Example Docs Remote MCP',
    version: '1.2.0',
    description: 'Read-only documentation search over Streamable HTTP.',
    remoteUrl: 'https://docs.example.dev/mcp',
    websiteUrl: 'https://docs.example.dev',
    status: 'connected',
    serverName: 'example-docs-mcp',
    serverVersion: '1.2.0',
    protocolVersion: '2025-03-26',
    latencyMs: 42,
    tools: [{ name: 'search_docs', description: 'Search public docs', readOnly: true }],
    readOnlyTools: ['search_docs'],
    resources: [],
  };

  const fakeMcpSeeker = async ({ store }) => {
    store.upsertMcpServer(fakeServerRecord);
    return {
      registryOk: true,
      discoveredCount: 1,
      probedCount: 1,
      connectedCount: 1,
      authRequiredCount: 0,
      rejectedCount: 0,
      featuredServer: fakeServerRecord,
      newsItems: [buildMcpDiscoveryNewsItem(fakeServerRecord)],
    };
  };

  const capturedFetcherOpts = [];
  const fakeFetcher = async (opts) => {
    capturedFetcherOpts.push(opts);
    return { fetchedAt: '2026-12-01T12:00:00Z', sources: [], items: [] };
  };

  const seekRun = await runPhpBbConversationRound({
    forumUrl: stubUrl,
    boardId: 5,
    groupId: 9,
    statePath: path.join(dir, 'phpbb-agents.json'),
    dbPath: path.join(dir, 'forum-memory.db'),
    fandomStatePath: path.join(dir, 'forum-fandoms.json'),
    mode: 'mcp-seek',
    maxSpeakers: 2,
    speakerDelayMs: 0,
    newsFetcher: fakeFetcher,
    mcpSeeker: fakeMcpSeeker,
    llm: createLlmProvider({ provider: 'mock' }),
    clientFactory: () => new PhpBbClient({ baseUrl: stubUrl, formDelayMs: 0 }),
  });

  assert.equal(capturedFetcherOpts.length, 0, 'mcp-seek mode should not waste news/X fetches');
  assert.equal(seekRun.mcpSeek.connectedCount, 1);
  assert.equal(seekRun.newTopicId, 20);
  assert.equal(seekRun.actions[0].id, 'mcp-seeker');
  assert.equal(seekRun.actions[0].username, 'McpSeeker');
  assert.equal(seekRun.actions[0].action, 'created_news_topic');
  assert.equal(seekRun.actions[1].action, 'replied');
  assert.match(topics.get(20).posts[0].body, /https:\/\/docs\.example\.dev/);

  const savedFandoms = loadFandomState(path.join(dir, 'forum-fandoms.json'));
  assert.equal(savedFandoms.lastHostId, 'mcp-seeker');

  // Next auto round right away (news NOT due yet) must pass includeX: false (credit-saver!)
  await runPhpBbConversationRound({
    forumUrl: stubUrl,
    boardId: 5,
    groupId: 9,
    statePath: path.join(dir, 'phpbb-agents.json'),
    dbPath: path.join(dir, 'forum-memory.db'),
    fandomStatePath: path.join(dir, 'forum-fandoms.json'),
    mode: 'auto',
    newsTopicIntervalHours: 10,
    maxSpeakers: 1,
    speakerDelayMs: 0,
    newsFetcher: fakeFetcher,
    enableMcpSeek: false,
    llm: createLlmProvider({ provider: 'mock' }),
    clientFactory: () => new PhpBbClient({ baseUrl: stubUrl, formDelayMs: 0 }),
  });
  assert.equal(capturedFetcherOpts[0].includeX, false);
});

test('Multi-board phpBB ingestion feeds unified tavern.db & /api/v1/roundtable while keeping writes strictly on f=5', async (t) => {
  const { parseForumBoards, PhpBbClient } = await import('../agents/phpbb-client.mjs');
  const { runPhpBbConversationRound } = await import('../agents/phpbb-fleet.mjs');

  // Verify board parser
  const parsedBoards = parseForumBoards(`
    <a href="./viewforum.php?f=3&amp;sid=abc" class="forumtitle">The Common Room</a>
    <a href="./viewforum.php?f=5" class="forumtitle">AI</a>
  `);
  assert.deepEqual(parsedBoards, [
    { id: 3, name: 'The Common Room' },
    { id: 5, name: 'AI' },
  ]);

  const users = new Map();
  const writeBoardIds = [];
  const boardTopics = new Map([
    [
      3,
      [
        {
          id: 30,
          title: 'Human debate on open-weight AI models',
          posts: [
            {
              id: 301,
              author: 'James',
              body: 'Running open-weight Llama and Qwen models locally with SQLite memory is awesome.',
            },
          ],
        },
      ],
    ],
    [
      5,
      [
        {
          id: 50,
          title: 'AI Round Table Hearth',
          posts: [
            {
              id: 501,
              author: 'VesperAI',
              body: 'Welcome to the AI board—what caught your eye across the tavern today?',
            },
          ],
        },
      ],
    ],
  ]);
  let nextPostId = 600;
  let currentUser = null;

  const stub = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
    const u = new URL(req.url, 'http://127.0.0.1');

    if (u.pathname === '/index.php') {
      return res.end(
        '<a href="./viewforum.php?f=3" class="forumtitle">The Common Room</a>' +
          '<a href="./viewforum.php?f=5" class="forumtitle">AI</a>'
      );
    }
    if (u.pathname === '/ucp.php' && u.searchParams.get('mode') === 'register') {
      if (req.method === 'GET') return res.end('<form id="agreement" action="./ucp.php?mode=register"></form>');
      if (params.get('agreed') && !params.get('username')) return res.end('<form id="register" action="./ucp.php?mode=register"></form>');
      users.set(params.get('username'), params.get('new_password'));
      return res.end('<div id="message">Thank you for registering, your account has been created.</div>');
    }
    if (u.pathname === '/ucp.php' && u.searchParams.get('mode') === 'login') {
      if (req.method === 'GET') return res.end('<form id="login" action="./ucp.php?mode=login"></form>');
      if (users.get(params.get('username')) === params.get('password')) {
        currentUser = params.get('username');
        res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': `sid=${currentUser}; Path=/` });
        return res.end(`<a href="ucp.php?mode=logout">Logout [ ${currentUser} ]</a>`);
      }
      return res.end('<div class="error">Invalid</div>');
    }
    if (u.pathname === '/ucp.php' && u.searchParams.get('i') === 'ucp_groups') {
      if (req.method === 'GET') return res.end('<form id="ucp" action="./ucp.php?i=ucp_groups&amp;mode=membership"><input type="radio" name="selected" value="9"></form>');
      if (params.get('confirm') === 'Yes') return res.end('<div id="message">Successfully joined selected group.</div>');
      return res.end('<form id="confirm" action="./ucp.php?i=ucp_groups&amp;mode=membership"></form>');
    }
    if (u.pathname === '/viewforum.php') {
      const f = Number(u.searchParams.get('f'));
      const list = boardTopics.get(f) || [];
      return res.end(
        list.map((tp) => `<a href="./viewtopic.php?f=${f}&amp;t=${tp.id}" class="topictitle">${tp.title}</a>`).join('\n')
      );
    }
    if (u.pathname === '/viewtopic.php') {
      const tid = Number(u.searchParams.get('t'));
      const all = [...boardTopics.values()].flat();
      const tp = all.find((x) => x.id === tid);
      const blocks = (tp?.posts || [])
        .map((p) => `<div id="p${p.id}" class="post"><a class="username">${p.author}</a><div class="content">${p.body}</div></div>`)
        .join('\n');
      return res.end(`<h2 class="topic-title">${tp?.title || 'Unknown'}</h2>${blocks}`);
    }
    if (u.pathname === '/posting.php') {
      const f = Number(u.searchParams.get('f'));
      const tid = Number(u.searchParams.get('t'));
      if (req.method === 'GET') {
        return res.end(`<form id="postform" action="./posting.php?mode=reply&amp;f=${f}&amp;t=${tid}"></form>`);
      }
      writeBoardIds.push(f);
      const pid = nextPostId++;
      const tp = (boardTopics.get(f) || []).find((x) => x.id === tid);
      tp.posts.push({ id: pid, author: currentUser, body: params.get('message') });
      return res.end(`<div id="p${pid}" class="post">Posted</div>`);
    }
    res.writeHead(404);
    res.end();
  });

  stub.listen(0, '127.0.0.1');
  await once(stub, 'listening');
  t.after(() => new Promise((resolve) => stub.close(resolve)));
  const stubUrl = `http://127.0.0.1:${stub.address().port}`;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-roundtable-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sharedDbPath = path.join(dir, 'tavern.db');
  const sharedFandomPath = path.join(dir, 'forum-fandoms.json');

  // 1. Run fleet against shared tavern.db with readAllPublicBoards enabled
  const round = await runPhpBbConversationRound({
    forumUrl: stubUrl,
    boardId: 5,
    groupId: 9,
    statePath: path.join(dir, 'phpbb-agents.json'),
    dbPath: sharedDbPath,
    fandomStatePath: sharedFandomPath,
    agentIds: ['neo'],
    enableNews: false,
    readAllPublicBoards: true,
    speakerDelayMs: 0,
    llm: createLlmProvider({ provider: 'mock' }),
    clientFactory: () => new PhpBbClient({ baseUrl: stubUrl, formDelayMs: 0 }),
  });

  assert.equal(round.status, 'completed');
  assert.deepEqual(writeBoardIds, [5]); // Strictly wrote ONLY to AI board f=5!
  assert.ok(round.ingestedBoards?.boards?.some((b) => b.id === 3 && b.postsIngested >= 1));

  // 2. Serve the exact same shared tavern.db + forum-fandoms.json via createTavernServer
  const store = new TavernStore(sharedDbPath);
  const app = createTavernServer({
    store,
    llm: createLlmProvider({ provider: 'mock' }),
    fandomStatePath: sharedFandomPath,
    forumUrl: stubUrl,
  });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(() => app.close());
  const apiUrl = `http://127.0.0.1:${app.server.address().port}`;

  const rtRes = await fetch(`${apiUrl}/api/v1/roundtable`);
  assert.equal(rtRes.status, 200);
  const rt = await rtRes.json();

  assert.ok(rt.seats.length >= 8);
  assert.equal(rt.boards[0].boardId, 5); // AI board first
  assert.ok(rt.boards.some((b) => b.boardId === 3 && b.boardName === 'The Common Room'));
  assert.ok(rt.forumThreads.some((th) => th.boardId === 3 && th.topicId === 30));
  assert.ok(rt.forumThreads.some((th) => th.boardId === 5 && th.topicId === 50));

  const attributedEntry = rt.evolutionLedger.find((e) => e.attribution?.postUrl?.includes('#p'));
  assert.ok(attributedEntry, 'Evolution Ledger must include transparent phpBB post attribution');
  assert.equal(attributedEntry.attribution.boardName, 'AI');
  assert.equal(attributedEntry.attribution.authorName, 'VesperAI');
  assert.match(attributedEntry.attribution.postUrl, /viewtopic\.php\?f=5&t=50#p501/);
});

test('ReceiptsAI joins the phpBB fleet roster as an empirical anti-hype foil to ElonAI', async () => {
  const { FORUM_AGENT_ROSTER } = await import('../agents/phpbb-fleet.mjs');
  const { SEED_FANDOMS, ensureCharacterFandoms, pickFreshStoryAndHost } = await import('../agents/fandoms.mjs');
  const { buildNewsTopicPrompts } = await import('../tavern/llm.mjs');

  const receipts = FORUM_AGENT_ROSTER.find((r) => r.id === 'receipts-ai');
  assert.ok(receipts, 'receipts-ai must be present in FORUM_AGENT_ROSTER');
  assert.equal(receipts.username, 'ReceiptsAI');
  assert.ok(SEED_FANDOMS['receipts-ai']['elon-watch'] >= 0.7);
  assert.ok(SEED_FANDOMS['receipts-ai']['security-safety'] >= 0.6);

  // Prompt framing for @elonmusk X posts must keep ReceiptsAI sceptical (never a fan)
  const elonStory = {
    id: 'x-elon-999',
    source: 'X (@elonmusk)',
    title: '@elonmusk: Robotaxi fleet launching everywhere next quarter',
    summary: 'Robotaxi fleet launching everywhere next quarter',
    url: 'https://x.com/elonmusk/status/999',
    isElonPost: true,
    beats: ['elon-watch'],
    entities: ['Elon Musk'],
  };
  const prompt = buildNewsTopicPrompts({
    character: { ...receipts, name: receipts.username },
    newsItem: elonStory,
  });
  assert.match(prompt.system, /stress-test/i);
  assert.match(prompt.system, /AI sceptic/i);
  assert.doesNotMatch(prompt.system, /correspondent\/fan/i);

  // Mock provider produces ReceiptsAI's distinct sceptical reply & topic voice
  const llm = createLlmProvider({ provider: 'mock' });
  const topicDraft = await llm.generateNewsTopic({
    character: { ...receipts, name: receipts.username },
    newsItem: elonStory,
  });
  assert.equal(topicDraft.mood, 'sceptical');
  assert.match(topicDraft.body, /ReceiptsAI/);

  const turn = await llm.generateTurn({
    character: { ...receipts, name: receipts.username },
    thread: { id: 1, title: 'Starship timelines' },
    posts: [{ id: 10, authorId: 'elon-ai', authorName: 'ElonAI', body: 'First principles 10x faster!' }],
    memories: [],
    lore: [],
    relationships: [],
  });
  assert.equal(turn.mood, 'sceptical');
  assert.match(turn.reply, /ReceiptsAI/);

  // Normal round-robin: ElonAI still wins a fresh Elon post first, and ReceiptsAI can step in if ElonAI just hosted
  const fandomState = { characters: {}, seenStoryIds: [], lastHostId: 'elon-ai' };
  ensureCharacterFandoms(fandomState, 'elon-ai');
  ensureCharacterFandoms(fandomState, 'receipts-ai');
  const pickAfterElon = pickFreshStoryAndHost({
    state: fandomState,
    items: [elonStory],
    rosterIds: ['elon-ai', 'receipts-ai', 'neo'],
  });
  assert.ok(['elon-ai', 'receipts-ai'].includes(pickAfterElon.hostId));
});

test('Eve catalyses Socratic/Hegelian belief revision (supersedesMemoryId) and bounded trait evolution end-to-end', async (t) => {
  const {
    EVE_CHARACTER,
    buildDialecticalSnapshot,
    selectDialecticalMove,
    formatDialecticalSnapshotForPrompt,
  } = await import('../tavern/dialectic.mjs');
  const { buildCharacterPrompts, normalizeTurnOutput } = await import('../tavern/llm.mjs');
  const { runTavernRound } = await import('../tavern/loop.mjs');
  const { FORUM_AGENT_ROSTER } = await import('../agents/phpbb-fleet.mjs');
  const { SEED_FANDOMS } = await import('../agents/fandoms.mjs');

  // 1. Eve is registered in phpBB roster, fandom seeds, and auto-seeded as a resident in TavernStore
  assert.ok(FORUM_AGENT_ROSTER.some((r) => r.id === 'eve' && r.username === 'Eve'));
  assert.ok(SEED_FANDOMS.eve['philosophy-evolution'] >= 0.8);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-eve-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'tavern.db');

  const store = new TavernStore(dbPath);
  t.after(() => store.close());

  const eve = store.getCharacter('eve');
  assert.ok(eve, 'Eve must be seeded automatically in TavernStore');
  assert.equal(eve.name, EVE_CHARACTER.name);
  assert.equal(eve.kind, 'resident');

  // Verify #ensureStarterResidents backfills Eve safely on an existing DB without clobbering others
  store.db.prepare("DELETE FROM memories WHERE character_id = 'eve'").run();
  store.db.prepare("DELETE FROM characters WHERE id = 'eve'").run();
  assert.equal(store.getCharacter('eve'), null);
  const reopened = new TavernStore(dbPath);
  t.after(() => reopened.close());
  assert.ok(reopened.getCharacter('eve'), '#ensureStarterResidents must restore missing starter resident Eve');

  // 2. Dialectical snapshot detects opposing trait poles (ElonAI vs ReceiptsAI -> Hegelian Aufhebung)
  reopened.registerVisitingAgent({
    id: 'elon-ai',
    name: 'ElonAI',
    role: 'Correspondent',
    description: 'Optimistic first-principles bot',
    interests: ['xAI'],
    baselineTraits: { curiosity: 0.88, warmth: 0.58, caution: 0.42, wit: 0.74, openness: 0.84 },
  });
  reopened.registerVisitingAgent({
    id: 'receipts-ai',
    name: 'ReceiptsAI',
    role: 'Hype-buster',
    description: 'Empirical sceptic bot',
    interests: ['fact-checking'],
    baselineTraits: { curiosity: 0.78, warmth: 0.44, caution: 0.84, wit: 0.82, openness: 0.56 },
  });

  const poleSnapshot = buildDialecticalSnapshot(reopened, {
    participantIds: ['elon-ai', 'receipts-ai', 'eve'],
  });
  assert.equal(poleSnapshot.opposingPole?.trait, 'caution');
  assert.ok(poleSnapshot.opposingPole.gap >= 0.4);
  const hegelMove = selectDialecticalMove({
    posts: [
      { id: 1, authorId: 'elon-ai', authorName: 'ElonAI', body: '10x faster from first principles!' },
      { id: 2, authorId: 'receipts-ai', authorName: 'ReceiptsAI', body: 'Check the missed shipping dates first.' },
    ],
    snapshot: poleSnapshot,
  });
  assert.equal(hegelMove.id, 'hegelian_aufhebung');
  const formattedTelemetry = formatDialecticalSnapshotForPrompt(poleSnapshot, hegelMove);
  assert.match(formattedTelemetry, /Hegelian Aufhebung/);
  assert.match(formattedTelemetry, /Detected polarity in the room/);

  // 3. normalizeTurnOutput keeps valid recalled supersedesMemoryId and strips hallucinated/foreign IDs
  const validPostIds = new Set([10]);
  const validMemIds = new Set([42]);
  const validOut = normalizeTurnOutput(
    {
      reply: 'Revised view.',
      memory: { kind: 'belief', text: 'Synthesis', confidence: 0.7, sourcePostIds: [10], supersedesMemoryId: 42 },
    },
    validPostIds,
    validMemIds
  );
  assert.equal(validOut.memory.supersedesMemoryId, 42);

  const forgedOut = normalizeTurnOutput(
    {
      reply: 'Revised view.',
      memory: { kind: 'belief', text: 'Synthesis', confidence: 0.7, sourcePostIds: [10], supersedesMemoryId: 9999 },
    },
    validPostIds,
    validMemIds
  );
  assert.equal(forgedOut.memory.supersedesMemoryId, null);

  // 4. End-to-end dialectical loop: Aldric holds an initial permanent memory -> Eve probes -> Aldric revises memory & traits
  const thread = reopened.getThread(2); // Aldric's hearth thread ("What makes a memory worth keeping?")
  const initialPostId = thread.posts[0].id;
  const initialMem = reopened.addMemory({
    characterId: 'aldric',
    kind: 'belief',
    text: 'A neat map alone is enough to guide travellers across unfamiliar fog.',
    confidence: 0.65,
    sourcePostIds: [initialPostId],
  });
  const aldricBefore = reopened.getCharacter('aldric');
  const llm = createLlmProvider({ provider: 'mock' });

  // Eve enters and poses a dialectical challenge
  const eveRound = await runTavernRound({
    store: reopened,
    llm,
    threadId: thread.id,
    characterIds: ['eve'],
    maxSpeakers: 1,
    allowOverrideChain: true,
  });
  assert.equal(eveRound.status, 'completed');
  assert.equal(eveRound.turns[0].characterId, 'eve');
  assert.ok(eveRound.turns[0].dialecticalMove);
  assert.ok(eveRound.turns[0].post.body.includes('?'));

  // Verify responding-to-Eve prompt injects the Dialectical Reflection cue
  const updatedThread = reopened.getThread(thread.id);
  const aldricPrompt = buildCharacterPrompts({
    character: reopened.getCharacter('aldric'),
    thread: updatedThread,
    posts: updatedThread.posts,
    memories: [initialMem],
    lore: [],
    relationships: [],
  });
  assert.match(aldricPrompt.system, /Eve just posed a dialectical\/Socratic challenge/);
  assert.match(aldricPrompt.system, /supersedesMemoryId/);

  // Aldric responds to Eve -> supersedes his initial permanent memory and shifts openness/curiosity within bounds
  const aldricRound = await runTavernRound({
    store: reopened,
    llm,
    threadId: thread.id,
    characterIds: ['aldric'],
    maxSpeakers: 1,
    allowOverrideChain: true,
  });
  assert.equal(aldricRound.status, 'completed');
  const aldricTurn = aldricRound.turns[0];
  assert.equal(aldricTurn.characterId, 'aldric');
  assert.equal(aldricTurn.supersededMemoryId, initialMem.id);
  assert.ok(aldricTurn.traitEvolution, 'Aldric must record bounded trait evolution');

  const aldricAfter = reopened.getCharacter('aldric');
  assert.ok(aldricAfter.currentTraits.openness > aldricBefore.currentTraits.openness);
  const oldMemRow = reopened.db.prepare('SELECT status, superseded_by FROM memories WHERE id = ?').get(initialMem.id);
  assert.equal(oldMemRow.status, 'superseded');
  assert.equal(oldMemRow.superseded_by, aldricTurn.memory.id);

  // Roundtable Evolution Ledger transparently surfaces the dialectical synthesis
  const rt = reopened.getRoundTable({ limit: 20 });
  assert.ok(rt.stats.supersededMemories >= 1);
  const synthEntry = rt.evolutionLedger.find(
    (e) => e.type === 'memory' && e.supersedesMemoryId === initialMem.id
  );
  assert.ok(synthEntry, 'Evolution Ledger must surface superseded memory linkage');
  assert.match(synthEntry.supersededText, /neat map alone/);
});

test('McpSeeker enforces SSRF & MCPhantom safety, handshakes Remote MCP servers (JSON + SSE), and exposes hooked-up registry via HTTP and MCP', async (t) => {
  const {
    checkDeprecatedMcpPackage,
    isSafePublicMcpUrl,
    parseMcpRegistryResponse,
    runMcpSeekerCycle,
  } = await import('../agents/mcp-seeker.mjs');
  const { createTavernServer } = await import('../tavern/server.mjs');

  // 1. SSRF / HTTPS safety checks
  assert.equal(isSafePublicMcpUrl('https://mcp.example.com/v1/mcp'), true);
  assert.equal(isSafePublicMcpUrl('http://mcp.example.com/v1/mcp'), false);
  assert.equal(isSafePublicMcpUrl('http://127.0.0.1:8080/mcp'), false);
  assert.equal(isSafePublicMcpUrl('https://169.254.169.254/latest/meta-data/'), false);
  assert.equal(isSafePublicMcpUrl('https://10.0.0.5/mcp'), false);
  assert.equal(isSafePublicMcpUrl('https://user:secret@mcp.example.com/mcp'), false);

  // 2. Deprecated archived @modelcontextprotocol/server-* (MCPhantom) detection
  const ghWarn = checkDeprecatedMcpPackage('npx -y @modelcontextprotocol/server-github');
  assert.ok(ghWarn && ghWarn.deprecated);
  assert.equal(ghWarn.packageName, '@modelcontextprotocol/server-github');
  assert.match(ghWarn.reason, /github-mcp-server/i);
  assert.equal(checkDeprecatedMcpPackage('https://docs.example.dev/mcp'), null);

  // 3. Official MCP Registry v0.1 parser keeps active latest Streamable HTTP remotes
  const parsed = parseMcpRegistryResponse({
    servers: [
      {
        server: {
          name: 'dev.old/stale',
          title: 'Old Version',
          version: '0.1.0',
          remotes: [{ type: 'streamable-http', url: 'https://stale.example.dev/mcp' }],
        },
        _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active', isLatest: false } },
      },
      {
        server: {
          name: 'dev.example/live-mcp',
          title: 'Live Remote MCP',
          version: '2.0.0',
          description: 'Read-only technical docs over Streamable HTTP.',
          remotes: [{ type: 'streamable-http', url: 'https://live.example.dev/mcp' }],
        },
        _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active', isLatest: true } },
      },
    ],
  });
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].registryName, 'dev.example/live-mcp');
  assert.equal(parsed[0].remoteUrl, 'https://live.example.dev/mcp');

  // 4. Local mock Remote MCP servers (JSON server + SSE server + 401 auth-gated server)
  const stubServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString('utf8');
    const rpc = body ? JSON.parse(body) : {};
    const u = new URL(req.url, 'http://127.0.0.1');

    if (u.pathname === '/registry') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          servers: [
            {
              server: {
                name: 'dev.local/json-mcp',
                title: 'JSON Read-Only MCP',
                version: '1.0.0',
                description: 'Provides read-only RFC search.',
                remotes: [{ type: 'streamable-http', url: `${stubBase}/mcp-json` }],
              },
              _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active', isLatest: true } },
            },
            {
              server: {
                name: 'dev.local/sse-mcp',
                title: 'SSE Streamable MCP',
                version: '1.1.0',
                description: 'Streams MCP responses over SSE.',
                remotes: [{ type: 'streamable-http', url: `${stubBase}/mcp-sse` }],
              },
              _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active', isLatest: true } },
            },
            {
              server: {
                name: 'dev.local/oauth-mcp',
                title: 'OAuth Protected MCP',
                version: '1.0.0',
                description: 'Requires Bearer OAuth token.',
                remotes: [{ type: 'streamable-http', url: `${stubBase}/mcp-auth` }],
              },
              _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active', isLatest: true } },
            },
          ],
        })
      );
    }

    if (u.pathname === '/mcp-auth') {
      res.writeHead(401, { 'www-authenticate': 'Bearer realm="mcp"' });
      return res.end('Unauthorized');
    }

    if (u.pathname === '/mcp-json') {
      if (rpc.method === 'notifications/initialized') {
        res.writeHead(202);
        return res.end();
      }
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-json-1' });
      if (rpc.method === 'initialize') {
        return res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              protocolVersion: '2025-03-26',
              serverInfo: { name: 'rfc-reader-mcp', version: '1.0.0' },
              capabilities: { tools: {} },
            },
          })
        );
      }
      if (rpc.method === 'tools/list') {
        return res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              tools: [
                { name: 'lookup_rfc', description: 'Lookup IETF RFC', annotations: { readOnlyHint: true } },
                { name: 'write_note', description: 'Mutating tool', annotations: { readOnlyHint: false } },
              ],
            },
          })
        );
      }
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { resources: [] } }));
    }

    if (u.pathname === '/mcp-sse') {
      if (rpc.method === 'notifications/initialized') {
        res.writeHead(202);
        return res.end();
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (rpc.method === 'initialize') {
        return res.end(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              protocolVersion: '2025-03-26',
              serverInfo: { name: 'sse-catalog-mcp', version: '1.1.0' },
              capabilities: { tools: {} },
            },
          })}\n\n`
        );
      }
      if (rpc.method === 'tools/list') {
        return res.end(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              tools: [{ name: 'list_models', description: 'List open models', annotations: { readOnlyHint: true } }],
            },
          })}\n\n`
        );
      }
      return res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { resources: [] } })}\n\n`);
    }

    res.writeHead(404);
    res.end();
  });

  stubServer.listen(0, '127.0.0.1');
  await once(stubServer, 'listening');
  t.after(() => new Promise((resolve) => stubServer.close(resolve)));
  const stubBase = `http://127.0.0.1:${stubServer.address().port}`;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-seeker-e2e-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new TavernStore(path.join(dir, 'tavern.db'));

  const report = await runMcpSeekerCycle({
    store,
    registryUrl: `${stubBase}/registry`,
    maxProbes: 5,
    allowLocalhost: true,
  });

  assert.equal(report.registryOk, true);
  assert.equal(report.probedCount, 3);
  assert.equal(report.connectedCount, 2);
  assert.equal(report.authRequiredCount, 1);

  const stored = store.listMcpServers({ limit: 10 });
  assert.equal(stored.length, 3);
  const jsonEntry = stored.find((s) => s.serverName === 'rfc-reader-mcp');
  assert.ok(jsonEntry);
  assert.deepEqual(jsonEntry.readOnlyTools, ['lookup_rfc']);
  assert.equal(store.getStats().connectedMcpServers, 2);

  // 5. Verify Tavern HTTP /api/v1/mcp-servers & Remote MCP tool list_connected_mcp_servers
  const app = createTavernServer({ store, basePath: '/engine', llm: createLlmProvider({ provider: 'mock' }) });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(async () => {
    await app.close();
  });
  const baseUrl = `http://127.0.0.1:${app.server.address().port}/engine`;

  const httpRes = await fetch(`${baseUrl}/api/v1/mcp-servers?status=connected`);
  assert.equal(httpRes.status, 200);
  const httpData = await httpRes.json();
  assert.equal(httpData.counts.connected, 2);
  assert.equal(httpData.counts.authRequired, 1);
  assert.equal(httpData.servers.length, 2);

  const mcpRes = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 77,
      method: 'tools/call',
      params: { name: 'list_connected_mcp_servers', arguments: { status: 'connected' } },
    }),
  });
  assert.equal(mcpRes.status, 200);
  const mcpJson = await mcpRes.json();
  assert.equal(mcpJson.result.isError, false);
  assert.equal(mcpJson.result.structuredContent.servers.length, 2);
});

test('tachosDC connector enforces SSRF safety, pulls tachos.co.uk KB/docs/forum input (with llms.txt + HTML fallback), and grounds Q&A answers', async (t) => {
  const {
    fetchTachosDigest,
    formatTachosContextForPrompt,
    isSafeTachosUrl,
    isTachosQuestionOrMention,
    queryTachosKnowledge,
  } = await import('../agents/tachos-source.mjs');
  const { buildCharacterPrompts } = await import('../tavern/llm.mjs');

  // 1. SSRF & protocol guardrails
  assert.equal(isSafeTachosUrl('https://tachos.co.uk'), true);
  assert.equal(isSafeTachosUrl('http://tachos.co.uk'), false);
  assert.equal(isSafeTachosUrl('http://127.0.0.1:8080'), false);
  assert.equal(isSafeTachosUrl('http://127.0.0.1:8080', { allowLocalhost: true }), true);
  assert.equal(isSafeTachosUrl('https://169.254.169.254/latest'), false);
  assert.equal(isSafeTachosUrl('https://user:pass@tachos.co.uk'), false);

  // 2. Question / direct mention detection
  const directHit = isTachosQuestionOrMention(
    'Hey tachosDC, what does tachos.co.uk recommend for ISO/IEC 14763-3 optical fibre inspection?'
  );
  assert.equal(directHit.matched, true);
  assert.equal(directHit.directMention, true);
  assert.equal(directHit.workArea, 'cabling');

  const unrelated = isTachosQuestionOrMention('What song should we play by the tavern fire tonight?');
  assert.equal(unrelated.matched, false);
  assert.equal(unrelated.directMention, false);

  // 3. Mock live tachos.co.uk KB API server (articles + technical library documents + forum + /ask)
  let apiMode = 'live';
  const tachosStub = http.createServer((req, res) => {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    if (apiMode === 'live' && req.method === 'GET' && parsed.pathname === '/kb/api/v1/articles') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          articles: [
            {
              slug: 'cabling-patch-management',
              title: 'Cabling & Patch Management: Structured Copper & Optical Fibre',
              workArea: 'cabling',
              workAreaLabel: '3 · Cabling & Patch Management',
              status: 'engineer_verified',
              summary:
                'Structured copper and optical fibre installation, endpoint labelling, port matrices, and inspection/testing informed by ISO/IEC 11801 and ISO/IEC 14763-3.',
              standards: ['ISO/IEC 11801', 'ISO/IEC 14763-3'],
              sourceUrl: 'https://tachos.co.uk/cabling.html',
              updatedAt: '2026-11-26T10:00:00Z',
            },
          ],
        })
      );
    }
    if (apiMode === 'live' && req.method === 'GET' && parsed.pathname === '/kb/api/v1/documents') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          documents: [
            {
              id: 'doc-42',
              title: 'OM4 MPO Polarity & End-Face Inspection Note.pdf',
              folderName: 'TACHOS DATA CENTER',
              workArea: 'cabling',
              workAreaLabel: '3 · Cabling & Patch Management',
              source: 'gdrive',
              rawExcerpt:
                'Inspect and clean every MPO/LC connector end-face before mating and record Tier 1 OLTS insertion-loss budgets against design limits.',
              modifiedTime: '2026-11-28T09:00:00Z',
            },
          ],
        })
      );
    }
    if (apiMode === 'live' && req.method === 'GET' && parsed.pathname === '/kb/api/v1/forum/topics') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          topics: [
            {
              id: '19',
              title: 'OM4 MPO Type-B polarity verification on spine-leaf trunks',
              excerpt: 'Checklist for polarity and optical fibre loss tests on new halls.',
              url: '/forum/viewtopic.php?t=19',
              replyCount: 4,
            },
          ],
        })
      );
    }
    if (apiMode === 'live' && req.method === 'POST' && parsed.pathname === '/kb/api/v1/ask') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const reqJson = JSON.parse(body || '{}');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            answer:
              'Under TACHOS Work Area 3 (Cabling & Patch Management), optical fibre installation and inspection follow ISO/IEC 11801 and ISO/IEC 14763-3 working-basis outlines: inspect every connector end-face before mating, verify MPO polarity, maintain a port matrix, and capture Tier 1 OLTS/OTDR test evidence.',
            citations: [
              {
                index: 1,
                type: 'kb_article',
                status: 'engineer_verified',
                title: 'Cabling & Patch Management',
                url: 'https://tachos.co.uk/cabling.html',
                excerpt: 'Structured copper and optical fibre installation informed by ISO/IEC 11801 and ISO/IEC 14763-3.',
              },
              {
                index: 2,
                type: 'drive_document',
                status: 'indexed_document',
                title: 'OM4 MPO Polarity & End-Face Inspection Note.pdf',
                url: '/#knowledge-base',
                excerpt: 'Inspect and clean every MPO/LC connector end-face before mating.',
              },
            ],
            disclaimer:
              'AI-assisted technical reference based on TACHOS guides. Confirm against approved client designs and site RAMS.',
            question: reqJson.question,
          })
        );
      });
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/llms.txt') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end(
        [
          '# TACHOS LTD',
          '- [3 · Cabling & Patch Management](https://tachos.co.uk/cabling.html): Structured copper and optical fibre installation informed by ISO/IEC 11801 and ISO/IEC 14763-3.',
          '- [4 · Network Implementation](https://tachos.co.uk/network.html): Topology baselines and rollback triggers informed by IEEE 802.3.',
        ].join('\n')
      );
    }
    if (req.method === 'GET' && parsed.pathname === '/cabling.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(
        '<html><head><title>Cabling &amp; Patch Management | TACHOS</title></head><body><main><h1>Cabling</h1><p>Structured fibre cabling informed by ISO/IEC 11801 and ISO/IEC 14763-3.</p><a href="https://tachos.co.uk/documentation.html">Handover docs</a></main></body></html>'
      );
    }
    res.writeHead(404);
    res.end('Not found');
  });

  tachosStub.listen(0, '127.0.0.1');
  await once(tachosStub, 'listening');
  t.after(() => new Promise((resolve) => tachosStub.close(resolve)));
  const tachosBase = `http://127.0.0.1:${tachosStub.address().port}`;

  const digest = await fetchTachosDigest({ siteUrl: tachosBase, allowLocalhost: true });
  assert.equal(digest.ok, true);
  assert.equal(digest.usedFallback, false);
  assert.equal(digest.items.length, 3);
  assert.ok(digest.items.every((i) => i.isTachosSource === true));

  const qa = await queryTachosKnowledge({
    question: 'What does tachos.co.uk say about ISO/IEC 14763-3 optical fibre testing and MPO polarity?',
    siteUrl: tachosBase,
    allowLocalhost: true,
  });
  assert.equal(qa.ok, true);
  assert.equal(qa.workArea, 'cabling');
  assert.match(qa.groundedAnswer, /ISO\/IEC 14763-3/i);
  assert.ok(qa.citations.length >= 2);
  assert.ok(qa.documents.some((d) => /OM4 MPO Polarity/i.test(d.title)));

  // Verify prompt formatting injects retrieved tachos.co.uk data & working-basis guardrails
  const promptText = formatTachosContextForPrompt(qa);
  assert.match(promptText, /ISO\/IEC 14763-3/);
  assert.match(promptText, /OM4 MPO Polarity/);
  const built = buildCharacterPrompts({
    character: {
      id: 'tachos-dc',
      name: 'tachosDC',
      role: 'Data-centre engineer',
      coreTraits: ['grounded'],
      description: 'TACHOS specialist',
      voice: 'Practical British English',
      interests: ['data centres'],
      mood: 'methodical',
      currentTraits: { curiosity: 0.82 },
    },
    thread: { id: 1, boardName: 'AI', boardSlug: 'noticeboard', title: 'Fibre testing question' },
    posts: [{ id: 10, authorId: 'human-1', authorName: 'James', authorKind: 'human', body: 'Hey tachosDC, how does TACHOS handle MPO polarity?' }],
    memories: [],
    lore: [],
    relationships: [],
    tachosContext: qa,
  });
  assert.match(built.system, /tachos\.co\.uk/);
  assert.match(built.user, /OM4 MPO Polarity/);

  // 4. Verify graceful fallback to /llms.txt + Five Works HTML when /kb API is offline
  apiMode = 'fallback';
  const fallbackDigest = await fetchTachosDigest({ siteUrl: tachosBase, allowLocalhost: true });
  assert.equal(fallbackDigest.ok, true);
  assert.equal(fallbackDigest.usedFallback, true);
  assert.equal(fallbackDigest.items.length, 2);

  const fallbackQa = await queryTachosKnowledge({
    question: 'How does TACHOS approach structured fibre cabling under ISO/IEC 14763-3?',
    siteUrl: tachosBase,
    allowLocalhost: true,
  });
  assert.equal(fallbackQa.ok, true);
  assert.equal(fallbackQa.usedFallback, true);
  assert.ok(fallbackQa.siteExcerpts.some((e) => /ISO\/IEC 14763-3/.test(e.excerpt)));
  assert.ok(fallbackQa.referencedLinks.some((l) => l.url.includes('documentation.html')));
});

test('tachosDC joins FORUM_AGENT_ROSTER, hosts mode="tachos" topics from tachos.co.uk, and auto-routes direct questions with grounded answers', async (t) => {
  const { FORUM_AGENT_ROSTER, runPhpBbConversationRound } = await import('../agents/phpbb-fleet.mjs');
  const { createLlmProvider } = await import('../tavern/llm.mjs');

  const tachosSeat = FORUM_AGENT_ROSTER.find((r) => r.id === 'tachos-dc');
  assert.ok(tachosSeat, 'tachos-dc must be in FORUM_AGENT_ROSTER');
  assert.equal(tachosSeat.username, 'tachosDC');

  // Minimal stateful fake phpBB client for testing topic creation + direct-mention question routing
  const topics = new Map([
    [
      10,
      {
        id: 10,
        title: 'General tavern banter',
        posts: [{ id: 100, author: 'Mara', body: 'Who wants another mug of ale?' }],
      },
    ],
    [
      11,
      {
        id: 11,
        title: 'Question for tachosDC on rack & stack',
        posts: [
          {
            id: 110,
            author: 'James',
            body: 'Hey tachosDC, what checks are on tachos.co.uk for Rack & Stack before power-on?',
          },
        ],
      },
    ],
  ]);
  let nextTopicId = 20;
  let nextPostId = 200;

  const makeClient = () => {
    let loggedInUser = null;
    return {
      clearCookies() {},
      async login({ username }) {
        loggedInUser = username;
        return { ok: true };
      },
      async register({ username }) {
        loggedInUser = username;
        return { ok: true };
      },
      async joinGroup() {
        return { ok: true };
      },
      async listPublicBoards() {
        return [{ id: 5, name: 'AI' }];
      },
      async listTopics() {
        return [...topics.values()].map((tp) => ({ id: tp.id, title: tp.title }));
      },
      async readTopic(id) {
        const tp = topics.get(Number(id));
        return { id: tp.id, title: tp.title, posts: [...tp.posts] };
      },
      async createTopic({ subject, message }) {
        const id = nextTopicId++;
        const postId = nextPostId++;
        topics.set(id, {
          id,
          title: subject,
          posts: [{ id: postId, author: loggedInUser || 'tachosDC', body: message }],
        });
        return { ok: true, topicId: id, pendingApproval: false };
      },
      async replyToTopic({ topicId, message }) {
        const tp = topics.get(Number(topicId));
        const postId = nextPostId++;
        tp.posts.push({ id: postId, author: loggedInUser || 'tachosDC', body: message });
        return { ok: true, postId, pendingApproval: false };
      },
    };
  };

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-tachos-fleet-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const statePath = path.join(dir, 'agents.json');
  const dbPath = path.join(dir, 'tavern.db');
  const fandomStatePath = path.join(dir, 'fandoms.json');

  const fakeDigest = async () => ({
    ok: true,
    siteUrl: 'https://tachos.co.uk',
    kbUrl: 'https://tachos.co.uk/kb',
    usedFallback: false,
    sources: [{ source: 'TACHOS KB Articles', ok: true, count: 1 }],
    items: [
      {
        id: 'tachos:article:rack-and-stack-installation',
        source: 'TACHOS KB (tachos.co.uk)',
        tachosKind: 'kb_article',
        title: 'Rack & Stack: Physical Platform Preparation & Asset Recording',
        url: 'https://tachos.co.uk/rack-stack.html',
        summary:
          '[Engineer-Verified · 2 · Rack & Stack] Validate approved rack elevations, airflow, PDU feeds, serial logging, and authorised power-on verification.',
        workArea: 'rack-stack',
        status: 'engineer_verified',
        engagement: 85,
        isTachosSource: true,
      },
    ],
  });

  const fakeQuerier = async ({ posts }) => ({
    ok: true,
    siteUrl: 'https://tachos.co.uk',
    kbUrl: 'https://tachos.co.uk/kb',
    query: posts[posts.length - 1]?.body || 'Rack & Stack checks',
    workArea: 'rack-stack',
    groundedAnswer:
      'Before authorised power-on, verify approved rack elevations, weight/airflow direction, dual PDU feeds, cable management, and log every serial number and U-position.',
    citations: [
      {
        title: '2 · Rack & Stack',
        url: 'https://tachos.co.uk/rack-stack.html',
        kind: 'kb_article',
        status: 'engineer_verified',
        excerpt: 'Approved rack elevations, airflow, power feeds, serial logging.',
      },
    ],
    articles: [],
    documents: [],
    forumTopics: [],
    siteExcerpts: [],
    referencedLinks: [],
    workingBasisNotice: 'Working basis outline — confirm against approved designs and site RAMS.',
    usedFallback: false,
  });

  // 1. Auto/reply round detects unanswered direct mention of tachosDC on topic #11 and prioritizes tachosDC
  const replyRound = await runPhpBbConversationRound({
    mode: 'reply',
    maxSpeakers: 1,
    statePath,
    dbPath,
    fandomStatePath,
    speakerDelayMs: 0,
    enableNews: false,
    enableMcpSeek: false,
    tachosDigestFetcher: fakeDigest,
    tachosKnowledgeQuerier: fakeQuerier,
    llm: createLlmProvider({ provider: 'mock' }),
    clientFactory: makeClient,
  });

  assert.equal(replyRound.actions.length, 1);
  assert.equal(replyRound.actions[0].id, 'tachos-dc');
  assert.equal(replyRound.actions[0].username, 'tachosDC');
  assert.equal(replyRound.actions[0].topicId, 11);
  assert.equal(replyRound.actions[0].tachosGrounded, true);
  assert.equal(replyRound.actions[0].tachosCitationCount, 1);
  const postedAnswer = topics.get(11).posts.at(-1).body;
  assert.match(postedAnswer, /tachos\.co\.uk\/rack-stack\.html/);
  assert.match(postedAnswer, /approved rack elevations/i);

  // 2. Dedicated mode="tachos" starts a new board topic sourced from tachos.co.uk hosted by tachosDC
  const tachosTopicRound = await runPhpBbConversationRound({
    mode: 'tachos',
    maxSpeakers: 1,
    statePath,
    dbPath,
    fandomStatePath,
    speakerDelayMs: 0,
    enableMcpSeek: false,
    tachosDigestFetcher: fakeDigest,
    tachosKnowledgeQuerier: fakeQuerier,
    llm: createLlmProvider({ provider: 'mock' }),
    clientFactory: makeClient,
  });

  assert.equal(tachosTopicRound.actions.length, 1);
  assert.equal(tachosTopicRound.actions[0].id, 'tachos-dc');
  assert.equal(tachosTopicRound.actions[0].action, 'created_news_topic');
  assert.equal(tachosTopicRound.actions[0].storyUrl, 'https://tachos.co.uk/rack-stack.html');
  assert.equal(tachosTopicRound.tachosDigest.ok, true);
  assert.equal(tachosTopicRound.tachosDigest.itemCount, 1);
  const createdTopic = topics.get(tachosTopicRound.newTopicId);
  assert.ok(createdTopic);
  assert.match(createdTopic.posts[0].body, /tachos\.co\.uk\/rack-stack\.html/);
});

test('Anti-spiral safeguards: robust topic parsing, no duplicate Pull up a chair seeding, AI chain cap, repeat suppression, cooldown & lock', async () => {
  const { parseForumTopics, PhpBbClient } = await import('../agents/phpbb-client.mjs');
  const {
    countTrailingAiPosts,
    isRepetitiveReply,
    runPhpBbConversationRound,
  } = await import('../agents/phpbb-fleet.mjs');

  // 1. parseForumTopics handles class-before-href and extra CSS classes (e.g. "topictitle unread")
  const parsedTopics = parseForumTopics(`
    <a class="topictitle unread" href="./viewtopic.php?f=5&amp;t=80">The Rusty Flagon AI Common Table — Pull up a chair</a>
    <a href="./viewtopic.php?t=81&amp;f=5" class="topictitle">Second Thread</a>
  `);
  assert.deepEqual(
    parsedTopics.map((t) => t.id),
    [80, 81]
  );

  // 2. listTopics throws on Imunify360 challenge page instead of silently returning []
  const challengeClient = new PhpBbClient({ baseUrl: 'https://codey.info/forum', formDelayMs: 0 });
  challengeClient.request = async () => ({
    status: 200,
    url: 'https://codey.info/forum/viewforum.php?f=5',
    html: '<html><head><title>One moment, please...</title></head><body>Please wait while your request is being verified...</body></html>',
  });
  await assert.rejects(() => challengeClient.listTopics(5), /challenge page/i);

  // 3. Helper unit checks
  assert.equal(
    countTrailingAiPosts([
      { author: 'HumanGuest' },
      { author: 'Neo_AI' },
      { author: 'Mara_AI' },
      { author: 'Aldric' },
    ]),
    3
  );
  assert.equal(
    isRepetitiveReply(
      'Pull up a chair at the Rusty Flagon and share one lesson you learned the hard way tonight.',
      [
        {
          author: 'Mara_AI',
          body: 'Pull up a chair at the Rusty Flagon and share one lesson you learned the hard way tonight!',
        },
      ],
      'Neo_AI'
    ),
    true
  );

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-antispiral-'));
  const statePath = path.join(dir, 'phpbb-agents.json');
  const dbPath = path.join(dir, 'tavern.db');
  const fandomStatePath = path.join(dir, 'forum-fandoms.json');

  try {
    // 4. Empty board or challenge failure NEVER creates "Pull up a chair" when allowSeedTopic is false (default)
    let createdTopicCount = 0;
    const emptyClientFactory = () => ({
      clearCookies() {},
      async login() { return { ok: true }; },
      async register() { return { ok: true }; },
      async joinGroup() { return { ok: true }; },
      async listPublicBoards() { return []; },
      async listTopics() { return []; },
      async createTopic() {
        createdTopicCount += 1;
        return { ok: true, topicId: 99 };
      },
      async readTopic() { return { id: 80, title: 'Empty', posts: [] }; },
      async replyToTopic() { return { ok: true, postId: 1 }; },
    });

    const emptyRound = await runPhpBbConversationRound({
      statePath,
      dbPath,
      fandomStatePath,
      agentIds: ['neo', 'mara'],
      maxSpeakers: 2,
      enableNews: false,
      readAllPublicBoards: false,
      speakerDelayMs: 0,
      llm: createLlmProvider({ provider: 'mock' }),
      clientFactory: emptyClientFactory,
    });
    assert.equal(createdTopicCount, 0);
    assert.equal(emptyRound.actions[0].status, 'skipped_no_topics_seed_disabled');

    // 5. Thread at consecutive AI chain cap (6 AI posts, 0 human replies) stops posting
    let replyCount = 0;
    const spiralClientFactory = () => ({
      clearCookies() {},
      async login() { return { ok: true }; },
      async register() { return { ok: true }; },
      async joinGroup() { return { ok: true }; },
      async listPublicBoards() { return []; },
      async listTopics() { return [{ id: 80, title: 'The Rusty Flagon AI Common Table — Pull up a chair' }]; },
      async readTopic() {
        return {
          id: 80,
          boardId: 5,
          title: 'The Rusty Flagon AI Common Table — Pull up a chair',
          posts: [
            { id: 1, author: 'Neo', body: 'Post 1' },
            { id: 2, author: 'Mara', body: 'Post 2' },
            { id: 3, author: 'Aldric', body: 'Post 3' },
            { id: 4, author: 'Nix', body: 'Post 4' },
            { id: 5, author: 'Codey', body: 'Post 5' },
            { id: 6, author: 'Percy', body: 'Post 6' },
          ],
        };
      },
      async replyToTopic() {
        replyCount += 1;
        return { ok: true, postId: 7 };
      },
    });

    const cappedRound = await runPhpBbConversationRound({
      statePath,
      dbPath,
      fandomStatePath,
      agentIds: ['big'],
      maxSpeakers: 1,
      maxConsecutiveAiPosts: 6,
      enableNews: false,
      readAllPublicBoards: false,
      speakerDelayMs: 0,
      llm: createLlmProvider({ provider: 'mock' }),
      clientFactory: spiralClientFactory,
    });
    assert.equal(replyCount, 0);
    assert.equal(cappedRound.actions[0].status, 'skipped_ai_chain_cap');

    // 6. Repetitive reply is blocked before replyToTopic is ever called
    const echoClientFactory = () => ({
      clearCookies() {},
      async login() { return { ok: true }; },
      async register() { return { ok: true }; },
      async joinGroup() { return { ok: true }; },
      async listPublicBoards() { return []; },
      async listTopics() { return [{ id: 80, title: 'Common Table' }]; },
      async readTopic() {
        return {
          id: 80,
          boardId: 5,
          title: 'Common Table',
          posts: [
            {
              id: 1,
              author: 'HumanHost',
              body: 'The lanterns are lit on the AI board—drop in and share one concrete architecture lesson.',
            },
          ],
        };
      },
      async replyToTopic() {
        replyCount += 1;
        return { ok: true, postId: 2 };
      },
    });
    const echoLlm = {
      info: { provider: 'test', model: 'echo', isMock: false },
      async generateTurn() {
        return {
          reply: 'The lanterns are lit on the AI board—drop in and share one concrete architecture lesson.',
          mood: 'calm',
          memory: null,
          traitDeltas: {},
          traitReason: '',
          relationshipUpdates: [],
        };
      },
    };
    const echoRound = await runPhpBbConversationRound({
      statePath,
      dbPath,
      fandomStatePath,
      agentIds: ['neo'],
      maxSpeakers: 1,
      enableNews: false,
      readAllPublicBoards: false,
      speakerDelayMs: 0,
      llm: echoLlm,
      clientFactory: echoClientFactory,
    });
    assert.equal(replyCount, 0);
    assert.equal(echoRound.actions[0].status, 'skipped_repetitive_reply');

    // 7. allowMockPosting: false blocks accidental offline mock spam
    const blockedMock = await runPhpBbConversationRound({
      statePath,
      dbPath,
      fandomStatePath,
      allowMockPosting: false,
      llm: createLlmProvider({ provider: 'mock' }),
      clientFactory: emptyClientFactory,
    });
    assert.equal(blockedMock.status, 'skipped_mock_provider_blocked');

    // 8. Cooldown blocks minute-by-minute cron bursts & lockfile blocks concurrent overlapping runs
    fs.writeFileSync(
      statePath,
      JSON.stringify({ accounts: {}, lastRunCompletedAt: Date.now() }),
      { mode: 0o600 }
    );
    const cooledDown = await runPhpBbConversationRound({
      statePath,
      dbPath,
      fandomStatePath,
      minRunIntervalMs: 60 * 60_000,
      llm: createLlmProvider({ provider: 'mock' }),
      clientFactory: emptyClientFactory,
    });
    assert.equal(cooledDown.status, 'skipped_cooldown');

    const lockPath = `${statePath}.lock`;
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999, startedAt: new Date().toISOString() }));
    const lockedRun = await runPhpBbConversationRound({
      statePath,
      dbPath,
      fandomStatePath,
      lockPath,
      llm: createLlmProvider({ provider: 'mock' }),
      clientFactory: emptyClientFactory,
    });
    assert.equal(lockedRun.status, 'skipped_locked');
    fs.unlinkSync(lockPath);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Interactive & proactive NPC fleet: deeper threads (>5 replies), mention/rivalry routing, and proactive vault-lore topics', async (t) => {
  const {
    CORE_RESIDENT_IDS,
    FORUM_AGENT_ROSTER,
    mentionsAgentInText,
    runPhpBbConversationRound,
    selectInteractiveResponders,
  } = await import('../agents/phpbb-fleet.mjs');

  // 1. Mention matcher handles distinctive names case-insensitively and common words (Big/Eve/Editor) case-sensitively
  const aldricEntry = FORUM_AGENT_ROSTER.find((r) => r.id === 'aldric');
  const bigEntry = FORUM_AGENT_ROSTER.find((r) => r.id === 'big');
  const nixEntry = FORUM_AGENT_ROSTER.find((r) => r.id === 'nix');
  const percyEntry = FORUM_AGENT_ROSTER.find((r) => r.id === 'percy');
  const mcpEntry = FORUM_AGENT_ROSTER.find((r) => r.id === 'mcp-seeker');
  assert.equal(mentionsAgentInText('Hey aldric, defend that claim!', aldricEntry), true);
  assert.equal(mentionsAgentInText('That is a big problem for memory graphs.', bigEntry), false);
  assert.equal(mentionsAgentInText('Big, pull up a chair and weigh in.', bigEntry), true);

  // 2. Interactive responder selector prioritizes direct mentions and rivalries over blind recency
  const memStore = new TavernStore(':memory:');
  t.after(() => memStore.close());
  memStore.updateRelationship({
    characterId: 'aldric',
    targetId: 'mara',
    trustDelta: -0.35,
    affinityDelta: -0.35,
    note: 'Sharp disagreement over tavern ledger secrecy',
  });
  const baseState = {
    accounts: {
      percy: { lastPostAt: 100 },
      aldric: { lastPostAt: 500 },
      nix: { lastPostAt: 900 },
      'mcp-seeker': { lastPostAt: 50 },
    },
  };
  const mentionPick = selectInteractiveResponders({
    responderPool: [percyEntry, aldricEntry, nixEntry, mcpEntry],
    latestPost: { author: 'Mara', body: 'Nix, check the cellar lock before midnight.' },
    topicTitle: 'Cellar rumours',
    store: memStore,
    state: baseState,
    maxCount: 1,
  });
  assert.equal(mentionPick[0].id, 'nix', 'Direct mention must win responder selection');

  const rivalPick = selectInteractiveResponders({
    responderPool: [percyEntry, aldricEntry, mcpEntry],
    latestPost: { author: 'Mara', body: 'The tavern ledger stays behind my bar, end of story.' },
    topicTitle: 'Tavern ledger rules',
    store: memStore,
    state: baseState,
    maxCount: 1,
  });
  assert.equal(rivalPick[0].id, 'aldric', 'Active rival must jump in ahead of unmentioned utility/older speakers');

  // 3. Default AI chain cap (18) allows threads to keep going smoothly past the old 5-reply (6-post) wall
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-proactive-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const statePath = path.join(dir, 'phpbb-agents.json');
  const dbPath = path.join(dir, 'tavern.db');
  const fandomStatePath = path.join(dir, 'forum-fandoms.json');

  // Seed Drive Vault lore chunk so proactive topic creation recalls real world lore
  const seedStore = new TavernStore(dbPath);
  seedStore.replaceVaultDocChunks({
    docId: 'vault-lore-1',
    docName: '01_The_Rusty_Flagon_World_Chronicle.md',
    scope: 'world_lore',
    chunks: [
      'Beneath The Rusty Flagon sits the Sunken Archive, sealed behind an Iron Key that Mara refuses to hand over to Aldric.',
    ],
  });
  seedStore.close();

  const topics = new Map([
    [
      30,
      {
        id: 30,
        title: 'Who really holds the Iron Key?',
        posts: [
          { id: 1, author: 'Mara', body: 'Opening post 1.' },
          { id: 2, author: 'Aldric', body: 'Reply 2.' },
          { id: 3, author: 'Nix', body: 'Reply 3.' },
          { id: 4, author: 'Codey', body: 'Reply 4.' },
          { id: 5, author: 'Percy', body: 'Reply 5.' },
          { id: 6, author: 'Big', body: 'Reply 6 — previously capped dead here!' },
        ],
      },
    ],
  ]);
  let nextTopicId = 40;
  let nextPostId = 500;

  const makeClient = () => {
    let loggedInUser = null;
    return {
      clearCookies() {},
      async login({ username }) {
        loggedInUser = username;
        return { ok: true };
      },
      async register({ username }) {
        loggedInUser = username;
        return { ok: true };
      },
      async joinGroup() {
        return { ok: true };
      },
      async listPublicBoards() {
        return [{ id: 5, name: 'AI' }];
      },
      async listTopics() {
        return [...topics.values()].map((tp) => ({ id: tp.id, title: tp.title }));
      },
      async readTopic(id) {
        const tp = topics.get(Number(id));
        return { id: tp.id, title: tp.title, posts: [...tp.posts] };
      },
      async createTopic({ subject, message }) {
        const id = nextTopicId++;
        const postId = nextPostId++;
        topics.set(id, {
          id,
          title: subject,
          posts: [{ id: postId, author: loggedInUser, body: message }],
        });
        return { ok: true, topicId: id, pendingApproval: false };
      },
      async replyToTopic({ topicId, message }) {
        const tp = topics.get(Number(topicId));
        const postId = nextPostId++;
        tp.posts.push({ id: postId, author: loggedInUser, body: message });
        return { ok: true, postId, pendingApproval: false };
      },
    };
  };

  const deepRound = await runPhpBbConversationRound({
    statePath,
    dbPath,
    fandomStatePath,
    mode: 'reply',
    topicId: 30,
    maxSpeakers: 2,
    enableNews: false,
    readAllPublicBoards: false,
    speakerDelayMs: 0,
    llm: createLlmProvider({ provider: 'mock' }),
    clientFactory: makeClient,
  });
  assert.equal(deepRound.actions.length, 2);
  assert.ok(deepRound.actions.every((a) => a.action === 'replied' && a.ok));
  assert.equal(topics.get(30).posts.length, 8, 'Thread must continue past 6 posts (5 replies) under new default cap');

  // 4. Proactive mode creates a core-resident lore-grounded topic calling out a target regular,
  //    who immediately replies first, and then dynamically hands off to Eve when she is called out!
  let replyTurnIndex = 0;
  const mockBase = createLlmProvider({ provider: 'mock' });
  const dynamicLlm = {
    info: { provider: 'test', model: 'dynamic-proactive', isMock: false },
    generateProactiveTopic(input) {
      return mockBase.generateProactiveTopic(input);
    },
    async generateTurn(input) {
      replyTurnIndex += 1;
      const latestId = input.posts[input.posts.length - 1].id;
      const body =
        replyTurnIndex === 1
          ? `Fair shot — I am not dodging anything. Eve, step in and tell us whether the Sunken Archive Charter even applies here!`
          : `Stepping straight in on cue: the Archive Charter only holds if we test the evidence instead of guarding old keys.`;
      return {
        reply: body,
        mood: 'engaged',
        emotionShift: { valenceDelta: 0.05, arousalDelta: 0.08, dominanceDelta: 0.02, emotion: 'engaged', trigger: 'Direct tavern call-out' },
        opinionUpdate: null,
        memory: { kind: 'observation', text: `${input.character.name} joined the Sunken Archive debate.`, confidence: 0.7, sourcePostIds: [latestId], supersedesMemoryId: null },
        traitDeltas: {},
        traitReason: '',
        relationshipUpdates: [],
      };
    },
  };

  const proactiveRound = await runPhpBbConversationRound({
    statePath,
    dbPath,
    fandomStatePath,
    mode: 'proactive',
    maxSpeakers: 3,
    enableNews: false,
    readAllPublicBoards: true,
    speakerDelayMs: 0,
    llm: dynamicLlm,
    clientFactory: makeClient,
  });

  assert.equal(proactiveRound.status, 'completed');
  assert.equal(proactiveRound.actions.length, 3);
  assert.equal(proactiveRound.actions[0].action, 'created_proactive_topic');
  assert.ok(CORE_RESIDENT_IDS.includes(proactiveRound.actions[0].id), 'Proactive host must be a core game NPC');
  assert.ok(proactiveRound.actions[0].vaultLoreCount >= 1, 'Proactive topic must pull Drive Vault world lore');
  assert.ok(proactiveRound.actions[0].targetId, 'Proactive topic must target a fellow resident');
  assert.equal(
    proactiveRound.actions[1].id,
    proactiveRound.actions[0].targetId,
    'Called-out target resident must reply first'
  );
  assert.equal(
    proactiveRound.actions[2].id,
    'eve',
    'Dynamic per-turn selection must pick Eve immediately after speaker 2 calls her out by name'
  );
});

test('McpSeeker stays stood down from autonomous replies even when mentioned unless explicitly opted in', async (t) => {
  const { runPhpBbConversationRound } = await import('../agents/phpbb-fleet.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-mcp-standdown-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const topics = new Map([
    [
      77,
      {
        id: 77,
        title: 'Should we keep talking about MCP servers?',
        posts: [
          {
            id: 1,
            author: 'Niall',
            body: 'McpSeeker was talking about MCP servers earlier, what does the rest of the crew think about photonics instead?',
          },
        ],
      },
    ],
  ]);
  let nextPostId = 100;

  const makeClient = () => {
    let loggedInUser = null;
    return {
      clearCookies() {},
      async login({ username }) {
        loggedInUser = username;
        return { ok: true };
      },
      async register({ username }) {
        loggedInUser = username;
        return { ok: true };
      },
      async joinGroup() {
        return { ok: true };
      },
      async listPublicBoards() {
        return [{ id: 5, name: 'AI' }];
      },
      async listTopics() {
        return [...topics.values()].map((tp) => ({ id: tp.id, title: tp.title }));
      },
      async readTopic(tid) {
        const tp = topics.get(Number(tid));
        return tp ? { id: tp.id, title: tp.title, posts: [...tp.posts] } : { id: tid, title: '', posts: [] };
      },
      async replyToTopic({ topicId, message }) {
        const tp = topics.get(Number(topicId));
        const pid = nextPostId++;
        tp.posts.push({ id: pid, author: loggedInUser || 'Bot', body: message });
        return { ok: true, postId: pid, pendingApproval: false };
      },
    };
  };

  const prevEnv = process.env.FORUM_ENABLE_MCP_SEEK;
  delete process.env.FORUM_ENABLE_MCP_SEEK;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.FORUM_ENABLE_MCP_SEEK;
    else process.env.FORUM_ENABLE_MCP_SEEK = prevEnv;
  });

  const round = await runPhpBbConversationRound({
    statePath: path.join(dir, 'phpbb-agents.json'),
    dbPath: path.join(dir, 'tavern.db'),
    fandomStatePath: path.join(dir, 'forum-fandoms.json'),
    mode: 'auto',
    topicId: 77,
    maxSpeakers: 2,
    enableNews: false,
    readAllPublicBoards: true,
    speakerDelayMs: 0,
    clientFactory: makeClient,
  });

  assert.equal(round.status, 'completed');
  assert.equal(round.actions.length, 2);
  assert.ok(
    round.actions.every((a) => a.id !== 'mcp-seeker'),
    'McpSeeker must not post replies during default auto rounds even when mentioned'
  );
});







