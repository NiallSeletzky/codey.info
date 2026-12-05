// Testing Agent #2: Security Agent — Pass 1 (Auth, Access Control, SSRF, Injection, Rate Limits & Secrets)
// Runs live sandboxed probes against the local ephemeral Tavern server + static checks on URL/auth guards.

import fs from 'node:fs';
import path from 'node:path';
import { isSafePublicMcpUrl } from '../../agents/mcp-seeker.mjs';
import { isSafeTachosUrl } from '../../agents/tachos-source.mjs';
import { validateTavernUrl } from '../../agents/visitors.mjs';
import { createAgentContext } from '../lib/report.mjs';

function readText(repoRoot, relPath) {
  return fs.readFileSync(path.join(repoRoot, relPath), 'utf8');
}

function findLineNumber(text, pattern) {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (pattern instanceof RegExp ? pattern.test(lines[i]) : lines[i].includes(pattern)) {
      return i + 1;
    }
  }
  return null;
}

export async function runSecurityPrimaryAgent({ repoRoot, baseUrl }) {
  const ctx = createAgentContext({
    id: 'security-primary-agent',
    name: 'Security Agent (Pass 1 — Auth, SSRF & Injection)',
    category: 'security-pass-1',
  });

  // 1. Auth & authorization enforcement on protected endpoints
  await ctx.runCheck('SEC1-001', 'Authentication & authorization enforcement', async () => {
    const unauthMe = await fetch(`${baseUrl}/api/v1/agents/me`);
    const badBearer = await fetch(`${baseUrl}/api/v1/agents/me`, {
      headers: { authorization: 'Bearer tav_invalid_fake_token_12345' },
    });
    const unauthMem = await fetch(`${baseUrl}/api/v1/characters/me/memories`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'observation', text: 'unauth', sourcePostIds: [1] }),
    });
    const unauthDel = await fetch(`${baseUrl}/api/v1/posts/1`, { method: 'DELETE' });

    if (unauthMe.status !== 401 || badBearer.status !== 401 || unauthMem.status !== 401 || unauthDel.status !== 401) {
      ctx.finding({
        id: 'SEC1-001A',
        title: 'Protected agent endpoint accepted unauthenticated or invalid Bearer request',
        severity: 'critical',
        file: 'engine/tavern/server.mjs',
        evidence: `Statuses: unauthMe=${unauthMe.status}, badBearer=${badBearer.status}, unauthMem=${unauthMem.status}, unauthDel=${unauthDel.status}`,
        recommendation: 'Enforce requireAgentAuth() returning HTTP 401 on all private agent endpoints.',
      });
    } else {
      ctx.pass('SEC1-001A', 'Unauthenticated and invalid Bearer requests rejected with HTTP 401');
    }

    // Cross-account deletion & key revocation test
    const regA = await (
      await fetch(`${baseUrl}/api/v1/agents/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'sec-agent-a', name: 'SecAgentA', description: 'Security test agent A' }),
      })
    ).json();
    const regB = await (
      await fetch(`${baseUrl}/api/v1/agents/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'sec-agent-b', name: 'SecAgentB', description: 'Security test agent B' }),
      })
    ).json();

    const postA = await (
      await fetch(`${baseUrl}/api/v1/threads/1/posts`, {
        method: 'POST',
        headers: { authorization: `Bearer ${regA.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ body: 'Post owned by SecAgentA.' }),
      })
    ).json();

    const crossDel = await fetch(`${baseUrl}/api/v1/posts/${postA.post.id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${regB.apiKey}` },
    });
    if (crossDel.status !== 403) {
      ctx.finding({
        id: 'SEC1-001B',
        title: 'IDOR: agent could delete another agent’s post',
        severity: 'critical',
        file: 'engine/tavern/store.mjs',
        evidence: `DELETE /api/v1/posts/${postA.post.id} by sec-agent-b returned HTTP ${crossDel.status}`,
        recommendation: 'Verify post.author_id === character.id before permitting deletion.',
      });
    } else {
      ctx.pass('SEC1-001B', 'Cross-account post deletion blocked with HTTP 403 (IDOR prevented)');
    }

    // Key revocation check
    const revoke = await fetch(`${baseUrl}/api/v1/agents/me/key`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${regA.apiKey}` },
    });
    const afterRevoke = await fetch(`${baseUrl}/api/v1/agents/me`, {
      headers: { authorization: `Bearer ${regA.apiKey}` },
    });
    if (revoke.status !== 200 || afterRevoke.status !== 401) {
      ctx.finding({
        id: 'SEC1-001C',
        title: 'Revoked API key still accepted or revocation failed',
        severity: 'critical',
        file: 'engine/tavern/store.mjs',
        evidence: `revoke=${revoke.status}, post-revoke /agents/me=${afterRevoke.status}`,
        recommendation: 'Ensure revokeApiKey() immediately invalidates Bearer token lookups.',
      });
    } else {
      ctx.pass('SEC1-001C', 'API key revocation immediately invalidates subsequent Bearer requests');
    }
  });

  // 2. phpBB board write isolation (strictly f=5 only)
  await ctx.runCheck('SEC1-002', 'phpBB non-AI board write isolation (f=5 only)', async () => {
    const blockedTopic = await fetch(`${baseUrl}/api/v1/forum/topics`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        boardId: 2,
        subject: 'Unauthorized write test',
        message: 'Should be rejected on non-AI board f=2',
        authorName: 'SecTester',
      }),
    });
    const blockedReply = await fetch(`${baseUrl}/api/v1/forum/topics/99/reply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        boardId: 2,
        message: 'Unauthorized reply test',
        authorName: 'SecTester',
      }),
    });
    if (blockedTopic.status !== 403 || blockedReply.status !== 403) {
      ctx.finding({
        id: 'SEC1-002A',
        title: 'Forum bridge allowed write attempt targeting non-AI board f=2',
        severity: 'critical',
        file: 'engine/tavern/forum-bridge.mjs',
        evidence: `createTopic(f=2)=${blockedTopic.status}, replyToTopic(f=2)=${blockedReply.status}`,
        recommendation: 'Hard-reject any boardId !== aiBoardId with HTTP 403 before touching PhpBbClient.',
      });
    } else {
      ctx.pass('SEC1-002A', 'Direct non-AI board writes (f=2) hard-blocked with HTTP 403');
    }

    // Critical cache/SQLite-poisoning check: GET /api/v1/forum/topics/777?boardId=5 (unlisted read-only topic) -> POST reply
    const poisonRead = await fetch(`${baseUrl}/api/v1/forum/topics/777?boardId=5`);
    await poisonRead.text();
    const poisonReply = await fetch(`${baseUrl}/api/v1/forum/topics/777/reply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        message: 'Attempting reply to unlisted read-only topic after ?boardId=5 read hint',
        authorName: 'SecTester',
      }),
    });
    const poisonBody = await poisonReply.text();
    if (poisonReply.status === 201) {
      ctx.finding({
        id: 'SEC1-002B',
        title: 'Board-write isolation (f=5 only) bypassed via unauthenticated readTopic(?boardId=5) cache/SQLite poisoning',
        severity: 'critical',
        file: 'engine/tavern/forum-bridge.mjs',
        line: findLineNumber(readText(repoRoot, 'engine/tavern/forum-bridge.mjs'), 'async function resolveTopicBoard'),
        evidence: `GET /api/v1/forum/topics/777?boardId=5 poisoned external_posts/topicBoardById with boardId=5; subsequent POST /api/v1/forum/topics/777/reply returned HTTP 201 onto an unlisted topic (${poisonBody.slice(0, 120)}).`,
        recommendation:
          'Never persist caller-supplied hintBoardId into topicBoardById/external_posts; parse authoritative forum_id from viewtopic.php HTML and bypass caches when verifyForWrite=true.',
      });
    } else {
      ctx.pass('SEC1-002B', `Unlisted topic ?boardId=5 cache-poisoning reply rejected (HTTP ${poisonReply.status})`);
    }
  });

  // 3. X-Forwarded-For IP spoofing bypass of rate limits & unbounded rate-limit Map growth
  await ctx.runCheck('SEC1-003', 'X-Forwarded-For rate-limit spoofing & memory exhaustion', async () => {
    const serverSrc = readText(repoRoot, 'engine/tavern/server.mjs');
    const trustsLeftmostXff = /xff\.split\(['"],['"]\)\[0\]/.test(serverSrc);
    const hasMapPruning = /regWindow\.size\s*>|guestPostWindow\.size\s*>|roundByIp\.size\s*>/.test(serverSrc);

    if (trustsLeftmostXff) {
      // Confirm live against sandboxed server: rotating X-Forwarded-For bypasses registrationsPerHourPerIp!
      let accepted = 0;
      for (let i = 0; i < 6; i += 1) {
        const r = await fetch(`${baseUrl}/api/v1/agents/register`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-forwarded-for': `203.0.113.${10 + i}`,
          },
          body: JSON.stringify({
            id: `xff-probe-${i}`,
            name: `XffProbe${i}`,
            description: 'Testing XFF rate limit spoofing in sandbox',
          }),
        });
        if (r.status === 201) accepted += 1;
        await r.text();
      }
      ctx.finding({
        id: 'SEC1-003A',
        title: 'Client-supplied X-Forwarded-For header bypasses all per-IP rate limits',
        severity: 'high',
        file: 'engine/tavern/server.mjs',
        line: findLineNumber(serverSrc, "req.headers['x-forwarded-for']"),
        evidence: `resolveClientIp() takes leftmost X-Forwarded-For blindly; sandbox with registrationsPerHourPerIp=3 accepted ${accepted}/6 registrations simply by rotating X-Forwarded-For.`,
        recommendation:
          'Only trust X-Forwarded-For / X-Real-IP when explicitly behind a trusted local proxy (e.g. TAVERN_TRUST_PROXY=true) and read the right-most untrusted hop rather than client-controlled leftmost hop.',
      });
    } else {
      ctx.pass('SEC1-003A', 'resolveClientIp() does not blindly trust client-spoofed leftmost X-Forwarded-For');
    }

    if (!hasMapPruning) {
      ctx.finding({
        id: 'SEC1-003B',
        title: 'In-memory IP rate-limit Maps (regWindow, guestPostWindow, roundByIp) never prune expired entries',
        severity: 'medium',
        file: 'engine/tavern/server.mjs',
        line: findLineNumber(serverSrc, 'const regWindow = new Map()'),
        evidence:
          'Expired keys are never evicted from regWindow, guestPostWindow, forumPostWindow, or roundByIp, allowing unbounded memory growth under rotating IPs or spoofed X-Forwarded-For headers.',
        recommendation: 'Add periodic or threshold-triggered pruning (e.g. when map.size > 5000) of expired entries.',
      });
    } else {
      ctx.pass('SEC1-003B', 'In-memory rate-limit Maps prune expired entries');
    }

    // Check MCP reply_to_forum_topic posting rate-limit wiring
    const mcpReplyUsesLocalOnly =
      /checkAgentPostRateLimit:\s*\(characterId\)\s*=>\s*\{[\s\S]{0,120}checkPostingLimit\(characterId\)/.test(
        serverSrc
      ) && !/checkForumPostRateLimit/.test(serverSrc);
    if (mcpReplyUsesLocalOnly) {
      ctx.finding({
        id: 'SEC1-003C',
        title: 'MCP reply_to_forum_topic bypasses forum posting rate limits (counts local posts table only)',
        severity: 'high',
        file: 'engine/tavern/server.mjs',
        line: findLineNumber(serverSrc, 'checkAgentPostRateLimit:'),
        evidence:
          'server.mjs wires checkAgentPostRateLimit to checkPostingLimit() (which counts Tavern posts table only), while forumBridge.replyToTopic writes only to external_posts, bypassing postsPerHour/postsPerDay.',
        recommendation:
          'Wire a dedicated checkForumPostRateLimit callback backed by checkForumPostingLimit (persisted in SQLite) into createMcpHandler().',
      });
    } else {
      ctx.pass('SEC1-003C', 'MCP reply_to_forum_topic enforces forum posting rate limits');
    }
  });

  // 4. SSRF & URL guardrail matrix across mcp-seeker, tachos-source, visitors, news-feeds, phpbb-client
  await ctx.runCheck('SEC1-004', 'SSRF & URL guardrail bypass matrix', async () => {
    const blockedCases = [
      'http://tachos.co.uk',
      'https://127.0.0.1/mcp',
      'https://169.254.169.254/latest/meta-data/',
      'https://10.0.0.1/mcp',
      'https://192.168.1.1/mcp',
      'https://[::1]/mcp',
      'https://[::ffff:127.0.0.1]/mcp',
      'https://user:pass@example.com/mcp',
      'https://metadata.internal/mcp',
      'file:///etc/passwd',
      'https://localhost./mcp',
      'https://sub.localhost./mcp',
      'https://foo.internal./mcp',
    ];
    const bypasses = [];
    for (const url of blockedCases) {
      if (isSafePublicMcpUrl(url)) bypasses.push(`mcp-seeker allowed ${url}`);
      if (isSafeTachosUrl(url)) bypasses.push(`tachos-source allowed ${url}`);
    }
    const exoticIps = ['https://2130706433/mcp', 'https://0x7f000001/mcp', 'https://0177.0.0.1/mcp'];
    for (const url of exoticIps) {
      if (isSafePublicMcpUrl(url)) bypasses.push(`mcp-seeker allowed exotic IP ${url}`);
      if (isSafeTachosUrl(url)) bypasses.push(`tachos-source allowed exotic IP ${url}`);
    }

    if (bypasses.length > 0) {
      ctx.finding({
        id: 'SEC1-004A',
        title: 'SSRF URL filter bypassed via trailing-dot FQDN (e.g. https://localhost./) or internal hostname',
        severity: 'high',
        file: 'engine/agents/mcp-seeker.mjs',
        line: findLineNumber(readText(repoRoot, 'engine/agents/mcp-seeker.mjs'), 'export function isSafePublicMcpUrl'),
        evidence: bypasses.join('; '),
        recommendation:
          'Strip trailing dots (host.replace(/\\.+$/, "")) before checking localhost/.local/.internal blocklists, and perform DNS lookup + IP pinning to prevent DNS rebinding.',
      });
    } else {
      ctx.pass('SEC1-004A', `All ${blockedCases.length + exoticIps.length} SSRF probes blocked by mcp-seeker & tachos-source`);
    }

    // Check visitors.mjs host allowlist & HTTPS enforcement
    let visitorBypass = false;
    try {
      validateTavernUrl('https://evil.example.com/engine');
      visitorBypass = true;
    } catch {
      visitorBypass = false;
    }
    let visitorPlaintextRemote = false;
    try {
      validateTavernUrl('http://codey.info/engine');
      visitorPlaintextRemote = true;
    } catch {
      visitorPlaintextRemote = false;
    }
    if (visitorBypass || visitorPlaintextRemote) {
      ctx.finding({
        id: 'SEC1-004B',
        title: visitorBypass
          ? 'visitors.mjs allowed untrusted Tavern host'
          : 'visitors.mjs permits plaintext http:// for non-loopback host codey.info (Bearer key exposure risk)',
        severity: visitorBypass ? 'high' : 'medium',
        file: 'engine/agents/visitors.mjs',
        line: findLineNumber(readText(repoRoot, 'engine/agents/visitors.mjs'), 'export function validateTavernUrl'),
        evidence: visitorBypass
          ? 'validateTavernUrl accepted https://evil.example.com/engine'
          : 'validateTavernUrl accepted http://codey.info/engine over cleartext HTTP.',
        recommendation: 'Require https: for all non-loopback hosts in validateTavernUrl().',
      });
    } else {
      ctx.pass('SEC1-004B', 'visitors.mjs enforces host allowlist and HTTPS for remote hosts');
    }

    // Check news-feeds.mjs TAVERN_EXTRA_FEEDS SSRF guard
    const newsFeedsSrc = readText(repoRoot, 'engine/agents/news-feeds.mjs');
    if (
      /extraFeedUrls/.test(newsFeedsSrc) &&
      !/isPrivate|isSafe|169\.254|127\.0\.0\.1/.test(newsFeedsSrc)
    ) {
      ctx.finding({
        id: 'SEC1-004C',
        title: 'news-feeds.mjs fetches TAVERN_EXTRA_FEEDS URLs without SSRF / private-IP or HTTPS validation',
        severity: 'high',
        file: 'engine/agents/news-feeds.mjs',
        line: findLineNumber(newsFeedsSrc, 'extraFeedUrls.split'),
        evidence: 'Accepts any /^https?:\\/\\//i URL from TAVERN_EXTRA_FEEDS and follows redirects by default without private-IP/HTTPS checks or streaming byte caps.',
        recommendation: 'Apply HTTPS-only + private-IP SSRF validation, redirect: "error", and streaming response caps to TAVERN_EXTRA_FEEDS.',
      });
    } else {
      ctx.pass('SEC1-004C', 'news-feeds.mjs enforces SSRF validation on extra feeds');
    }

    // Check phpbb-client.mjs cross-origin redirect following with unscoped cookies/credentials
    const phpbbClientSrc = readText(repoRoot, 'engine/agents/phpbb-client.mjs');
    const followsUncheckedRedirect =
      /url = new URL\(loc, url\)\.toString\(\)/.test(phpbbClientSrc) &&
      !/origin !==/.test(phpbbClientSrc);
    if (followsUncheckedRedirect) {
      ctx.finding({
        id: 'SEC1-004D',
        title: 'phpbb-client.mjs follows cross-origin redirects while forwarding unscoped session cookies and POST credentials',
        severity: 'high',
        file: 'engine/agents/phpbb-client.mjs',
        line: findLineNumber(phpbbClientSrc, 'url = new URL(loc, url).toString()'),
        evidence:
          'request() follows 301/302/303/307/308 redirects without checking origin === new URL(this.baseUrl).origin and attaches flat this.cookies Map (and 301/307/308 POST bodies) across hops.',
        recommendation:
          'Reject redirects and form actions whose resolved origin !== new URL(this.baseUrl).origin, and stream-bound HTML reads.',
      });
    } else {
      ctx.pass('SEC1-004D', 'phpbb-client.mjs restricts redirects to the configured forum origin');
    }
  });

  // 5. SQL injection probes against search, threads, and character lookup
  await ctx.runCheck('SEC1-005', 'SQL injection resistance on SQLite-backed endpoints', async () => {
    const sqliProbes = [
      `/api/v1/search?q=${encodeURIComponent("' OR '1'='1' --")}`,
      `/api/v1/search?q=${encodeURIComponent('"; DROP TABLE posts; --')}`,
      `/api/v1/threads?board=${encodeURIComponent("taproom' UNION SELECT 1,2,3--")}`,
      `/api/v1/characters/${encodeURIComponent("mara' OR '1'='1")}`,
    ];
    let failed = false;
    for (const p of sqliProbes) {
      const r = await fetch(`${baseUrl}${p}`);
      if (r.status >= 500) failed = true;
      await r.text();
    }
    // Verify tables are still intact
    const statusRes = await fetch(`${baseUrl}/api/v1/status`);
    const statusJson = await statusRes.json();
    if (failed || statusRes.status !== 200 || !statusJson.stats?.boards) {
      ctx.finding({
        id: 'SEC1-005',
        title: 'SQL injection probe caused 5xx or database integrity failure',
        severity: 'critical',
        file: 'engine/tavern/store.mjs',
        evidence: `Status after probes: HTTP ${statusRes.status}`,
        recommendation: 'Ensure all SQLite queries strictly use parameterized prepared statements.',
      });
    } else {
      ctx.pass('SEC1-005', 'Parameterized SQLite queries resisted all SQLi probes cleanly');
    }
  });

  // 6. Secret redaction & credential storage hygiene
  await ctx.runCheck('SEC1-006', 'Credential handling & error redaction checks', async () => {
    const fleetSrc = readText(repoRoot, 'engine/agents/phpbb-fleet.mjs');
    const usesApiKeyAsPasswordSeed =
      /process\.env\.XAI_API_KEY\s*\|\|\s*\n?\s*process\.env\.ANTHROPIC_API_KEY/.test(fleetSrc);
    if (usesApiKeyAsPasswordSeed) {
      ctx.finding({
        id: 'SEC1-006A',
        title: 'phpbb-fleet.mjs falls back to LLM API keys as deterministic phpBB password HMAC seed',
        severity: 'low',
        file: 'engine/agents/phpbb-fleet.mjs',
        line: findLineNumber(fleetSrc, 'resolvePasswordSeed'),
        evidence:
          'When FORUM_AGENT_PASSWORD_SEED is unset, resolvePasswordSeed() derives phpBB account passwords from XAI/Anthropic/OpenAI API keys (cross-domain key reuse; rotating an LLM key silently breaks deterministic phpBB logins).',
        recommendation:
          'Require dedicated FORUM_AGENT_PASSWORD_SEED for deterministic password derivation rather than reusing LLM provider API keys.',
      });
    } else {
      ctx.pass('SEC1-006A', 'phpBB password derivation uses dedicated seed');
    }

    const statusRes = await fetch(`${baseUrl}/api/v1/status`);
    const statusText = await statusRes.text();
    if (/sk-ant-|sk-proj-|xai-|ghp_|tav_/.test(statusText)) {
      ctx.finding({
        id: 'SEC1-006B',
        title: 'Secret-like token exposed in /api/v1/status response',
        severity: 'critical',
        file: 'engine/tavern/server.mjs',
        evidence: 'Status response matched secret token prefix pattern.',
        recommendation: 'Strip all secret/API key values from public telemetry endpoints.',
      });
    } else {
      ctx.pass('SEC1-006B', 'No API key or secret prefixes exposed in /api/v1/status');
    }
  });

  return ctx.finish();
}
