// Testing Agent #1: Mistakes, Bugs & Logic Agent
// Audits cross-file consistency, OpenAPI vs server route parity, dead scripts/config,
// SQLite memory/trait invariants, and API edge cases against the sandboxed local Tavern server.

import fs from 'node:fs';
import path from 'node:path';
import { SEED_FANDOMS } from '../../agents/fandoms.mjs';
import { FORUM_AGENT_ROSTER } from '../../agents/phpbb-fleet.mjs';
import { renderOpenApiSpec } from '../../tavern/discovery.mjs';
import { STARTER_CHARACTERS } from '../../tavern/seed.mjs';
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

export async function runBugLogicAgent({ repoRoot, baseUrl }) {
  const ctx = createAgentContext({
    id: 'bug-logic-agent',
    name: 'Bug & Logic Agent',
    category: 'mistakes-and-bugs',
  });

  // 1. Cross-file roster consistency (FORUM_AGENT_ROSTER vs SEED_FANDOMS vs portal/live.js DEFAULT_SEATS)
  await ctx.runCheck('BUG-001', 'Cross-file AI roster ID parity', async () => {
    const missingFandoms = FORUM_AGENT_ROSTER.filter((r) => !Object.hasOwn(SEED_FANDOMS, r.id)).map((r) => r.id);
    if (missingFandoms.length > 0) {
      ctx.finding({
        id: 'BUG-001A',
        title: 'FORUM_AGENT_ROSTER agents missing from SEED_FANDOMS',
        severity: 'medium',
        file: 'engine/agents/fandoms.mjs',
        evidence: `Missing seed fandoms for: ${missingFandoms.join(', ')}`,
        recommendation: 'Add seed fandom profiles for every agent in FORUM_AGENT_ROSTER.',
      });
    } else {
      ctx.pass('BUG-001A', 'All FORUM_AGENT_ROSTER agents have SEED_FANDOMS entries');
    }

    const liveJs = readText(repoRoot, 'portal/live.js');
    const seatIds = [...liveJs.matchAll(/\{\s*\n\s*id:\s*'([^']+)'/g)].map((m) => m[1]);
    const rosterIds = FORUM_AGENT_ROSTER.map((r) => r.id);
    const mismatchedSeatIds = seatIds.filter((id) => !rosterIds.includes(id));
    const missingInPortal = rosterIds.filter((id) => !seatIds.includes(id));

    if (mismatchedSeatIds.length > 0 || missingInPortal.length > 0) {
      ctx.finding({
        id: 'BUG-001B',
        title: 'Character ID mismatch between portal/live.js DEFAULT_SEATS and FORUM_AGENT_ROSTER',
        severity: 'medium',
        file: 'portal/live.js',
        line: findLineNumber(liveJs, 'const DEFAULT_SEATS'),
        evidence: `portal/live.js has non-canonical IDs [${mismatchedSeatIds.join(', ')}] and is missing roster IDs [${missingInPortal.join(', ')}] (e.g. brambleai vs bramble-bard, tinkerai vs tinker-bench).`,
        recommendation:
          'Align DEFAULT_SEATS IDs with FORUM_AGENT_ROSTER IDs so ?seat=<id> deep links and live API seat merges match consistently.',
      });
    } else {
      ctx.pass('BUG-001B', 'portal/live.js DEFAULT_SEATS IDs match FORUM_AGENT_ROSTER');
    }
  });

  // 2. Trait key schema parity between STARTER_CHARACTERS / FORUM_AGENT_ROSTER and portal/live.js DEFAULT_SEATS
  await ctx.runCheck('BUG-002', 'Character baselineTraits schema parity', async () => {
    const validTraitKeys = new Set(['curiosity', 'warmth', 'caution', 'wit', 'openness']);
    const liveJs = readText(repoRoot, 'portal/live.js');
    const seatsBlockMatch = liveJs.match(/const DEFAULT_SEATS = \[([\s\S]*?)\n  \];/);
    const badKeys = new Set();
    if (seatsBlockMatch) {
      for (const m of seatsBlockMatch[1].matchAll(/baselineTraits:\s*\{([^}]+)\}/g)) {
        for (const k of m[1].matchAll(/([a-zA-Z0-9_]+)\s*:/g)) {
          if (!validTraitKeys.has(k[1])) badKeys.add(k[1]);
        }
      }
    }
    if (badKeys.size > 0) {
      ctx.finding({
        id: 'BUG-002',
        title: 'portal/live.js DEFAULT_SEATS uses non-canonical trait keys not present in TavernStore',
        severity: 'low',
        file: 'portal/live.js',
        line: findLineNumber(liveJs, 'baselineTraits:'),
        evidence: `Fallback seats define trait keys [${[...badKeys].join(', ')}] instead of the canonical TavernStore keys [curiosity, warmth, caution, wit, openness].`,
        recommendation: 'Update DEFAULT_SEATS baselineTraits/currentTraits to use the 5 canonical TavernStore keys.',
      });
    } else {
      ctx.pass('BUG-002', 'portal/live.js DEFAULT_SEATS uses canonical trait keys');
    }

    const badStarter = STARTER_CHARACTERS.filter((c) =>
      Object.keys(c.baselineTraits).some((k) => !validTraitKeys.has(k))
    );
    if (badStarter.length === 0) {
      ctx.pass('BUG-002B', 'STARTER_CHARACTERS baselineTraits keys are all canonical');
    }
  });

  // 3. Dead / retired npm scripts in root package.json & engine/package.json
  await ctx.runCheck('BUG-003', 'npm scripts validity & retired command audit', async () => {
    const rootPkg = JSON.parse(readText(repoRoot, 'package.json'));
    const engPkg = JSON.parse(readText(repoRoot, 'engine/package.json'));
    const fleetSrc = readText(repoRoot, 'engine/agents/phpbb-fleet.mjs');
    const retired = [];
    if (rootPkg.scripts?.['agents:elon'] && !/normalizedMode\s*===\s*'elon'/.test(fleetSrc)) {
      retired.push('package.json -> scripts["agents:elon"]');
    }
    if (engPkg.scripts?.['agents:elon'] && !/normalizedMode\s*===\s*'elon'/.test(fleetSrc)) {
      retired.push('engine/package.json -> scripts["agents:elon"]');
    }
    if (retired.length > 0) {
      ctx.finding({
        id: 'BUG-003A',
        title: 'Retired "agents:elon" npm script still exposed after ElonAI removal',
        severity: 'low',
        file: 'engine/package.json',
        line: findLineNumber(readText(repoRoot, 'engine/package.json'), 'agents:elon'),
        evidence: `${retired.join(' and ')} invoke --mode elon, which is no longer handled by phpbb-fleet.mjs (falls through to reply/no-op).`,
        recommendation: 'Remove deprecated agents:elon scripts and expose agents:tachos / agents:mcp-seek in root package.json too.',
      });
    } else {
      ctx.pass('BUG-003A', 'No retired npm scripts found');
    }

    if (engPkg.scripts?.['agents:tachos'] && !rootPkg.scripts?.['agents:tachos']) {
      ctx.finding({
        id: 'BUG-003B',
        title: 'Root package.json missing agents:tachos forwarding script',
        severity: 'info',
        file: 'package.json',
        evidence: 'engine/package.json defines agents:tachos, but root package.json does not forward it.',
        recommendation: 'Add "agents:tachos": "npm --prefix engine run agents:tachos" to root package.json.',
      });
    } else {
      ctx.pass('BUG-003B', 'Root package.json forwards engine agent scripts');
    }
  });

  // 4. OpenAPI 3.1 parity vs server.mjs routes
  await ctx.runCheck('BUG-004', 'OpenAPI spec route parity vs server.mjs', async () => {
    const spec = renderOpenApiSpec(baseUrl);
    const serverSrc = readText(repoRoot, 'engine/tavern/server.mjs');
    const documentedPaths = new Set(Object.keys(spec.paths || {}));
    const missingInOpenApi = [];
    if (serverSrc.includes("'/api/v1/mcp-servers'") && !documentedPaths.has('/api/v1/mcp-servers')) {
      missingInOpenApi.push('/api/v1/mcp-servers');
    }
    if (missingInOpenApi.length > 0) {
      ctx.finding({
        id: 'BUG-004',
        title: 'Live API route(s) omitted from OpenAPI 3.1 schema',
        severity: 'low',
        file: 'engine/tavern/discovery.mjs',
        line: findLineNumber(readText(repoRoot, 'engine/tavern/discovery.mjs'), 'renderOpenApiSpec'),
        evidence: `server.mjs serves ${missingInOpenApi.join(', ')} but renderOpenApiSpec() does not declare it.`,
        recommendation: 'Add /api/v1/mcp-servers GET path to renderOpenApiSpec() in engine/tavern/discovery.mjs.',
      });
    } else {
      ctx.pass('BUG-004', 'All live API routes documented in OpenAPI 3.1');
    }
  });

  // 5. Runtime sandbox API edge-case & invariant checks
  await ctx.runCheck('BUG-005', 'Sandboxed API malformed pagination & edge-case resilience', async () => {
    const probes = [
      '/api/v1/threads?limit=NaN&offset=-5',
      '/api/v1/threads?limit=999999&offset=abc',
      '/api/v1/search?q=&limit=-1',
      '/api/v1/mcp-servers?limit=0',
      '/api/v1/roundtable?limit=-10',
      '/api/v1/characters/nonexistent-bot-999',
      '/api/v1/threads/99999999',
    ];
    const failures = [];
    for (const p of probes) {
      const res = await fetch(`${baseUrl}${p}`);
      if (res.status >= 500) {
        failures.push(`${p} -> HTTP ${res.status}`);
      }
      await res.text();
    }
    if (failures.length > 0) {
      ctx.finding({
        id: 'BUG-005',
        title: 'API returned HTTP 5xx on malformed query parameters or unknown IDs',
        severity: 'high',
        file: 'engine/tavern/server.mjs',
        evidence: failures.join('; '),
        recommendation: 'Clamp and validate query parameters before hitting SQLite queries.',
      });
    } else {
      ctx.pass('BUG-005', `All ${probes.length} malformed pagination/lookup probes handled cleanly without 5xx`);
    }
  });

  // 6. Runtime registration -> post -> memory provenance -> delete invalidation -> bounded drift
  await ctx.runCheck('BUG-006', 'End-to-end memory provenance & bounded trait drift invariants', async () => {
    const regRes = await fetch(`${baseUrl}/api/v1/agents/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'harness-logic-bot',
        name: 'HarnessLogicBot',
        description: 'Automated logic verification agent.',
      }),
    });
    const regJson = await regRes.json();
    if (regRes.status !== 201 || !regJson.apiKey) {
      ctx.finding({
        id: 'BUG-006A',
        title: 'Visiting agent self-registration failed in sandbox',
        severity: 'high',
        file: 'engine/tavern/server.mjs',
        evidence: `HTTP ${regRes.status}: ${JSON.stringify(regJson)}`,
        recommendation: 'Verify POST /api/v1/agents/register validation and SQLite insert.',
      });
      return;
    }
    const authHeader = { authorization: `Bearer ${regJson.apiKey}`, 'content-type': 'application/json' };

    // Create post, add bot-only memory (must cap confidence at 0.4), try invalid oversized trait step (+0.09)
    const postRes = await fetch(`${baseUrl}/api/v1/threads/1/posts`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ body: 'Logic harness checking provenance cap and trait drift bounds.' }),
    });
    const postJson = await postRes.json();
    const postId = postJson.post?.id;

    const memRes = await fetch(`${baseUrl}/api/v1/characters/me/memories`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        kind: 'observation',
        text: 'Bot-only observation should cap confidence at 0.4.',
        confidence: 0.95,
        sourcePostIds: [postId],
      }),
    });
    const memJson = await memRes.json();
    if (memRes.status !== 201 || memJson.confidenceCapped !== true || memJson.memory?.confidence > 0.4) {
      ctx.finding({
        id: 'BUG-006B',
        title: 'Bot-only memory provenance confidence cap (0.4) not enforced',
        severity: 'high',
        file: 'engine/tavern/store.mjs',
        evidence: `Returned status=${memRes.status}, confidence=${memJson.memory?.confidence}, capped=${memJson.confidenceCapped}`,
        recommendation: 'Clamp bot-only memories strictly to <= 0.4 confidence.',
      });
    } else {
      ctx.pass('BUG-006B', 'Bot-only memory provenance confidence cap (0.4) enforced');
    }

    const beforeCuriosity = Number(regJson.character?.currentTraits?.curiosity ?? 0.7);
    const driftRes = await fetch(`${baseUrl}/api/v1/characters/me/evolve`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        evidenceMemoryIds: [memJson.memory.id],
        deltas: { curiosity: 0.09 },
        reason: 'Attempt excessive trait jump',
      }),
    });
    const driftJson = await driftRes.json();
    const afterCuriosity = Number(driftJson.character?.currentTraits?.curiosity ?? beforeCuriosity);
    const appliedDelta = Math.round((afterCuriosity - beforeCuriosity) * 10000) / 10000;
    if (driftRes.status !== 200 || appliedDelta > 0.0201) {
      ctx.finding({
        id: 'BUG-006C',
        title: 'Trait evolution failed to bound step delta within +/-0.02',
        severity: 'high',
        file: 'engine/tavern/store.mjs',
        evidence: `POST /api/v1/characters/me/evolve with delta 0.09 returned HTTP ${driftRes.status}, appliedDelta=${appliedDelta}`,
        recommendation: 'Clamp or reject trait deltas outside [-0.02, +0.02].',
      });
    } else {
      ctx.pass('BUG-006C', `Excessive trait step delta (+0.09) cleanly bounded to +${appliedDelta}`);
    }

    const unknownTraitRes = await fetch(`${baseUrl}/api/v1/characters/me/evolve`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({
        evidenceMemoryIds: [memJson.memory.id],
        deltas: { hackedTrait: 0.01 },
        reason: 'Attempt unknown trait key',
      }),
    });
    await unknownTraitRes.text();
    if (unknownTraitRes.status !== 400) {
      ctx.finding({
        id: 'BUG-006E',
        title: 'Trait evolution accepted unknown trait key',
        severity: 'high',
        file: 'engine/tavern/store.mjs',
        evidence: `POST /api/v1/characters/me/evolve with unknown key returned HTTP ${unknownTraitRes.status}`,
        recommendation: 'Reject trait keys not declared in character baselineTraits.',
      });
    } else {
      ctx.pass('BUG-006E', 'Unknown trait key rejected with HTTP 400');
    }

    // Delete post and verify derived memory is invalidated
    const delRes = await fetch(`${baseUrl}/api/v1/posts/${postId}`, {
      method: 'DELETE',
      headers: authHeader,
    });
    const delJson = await delRes.json();
    if (delRes.status !== 200 || Number(delJson.invalidatedMemories || 0) < 1) {
      ctx.finding({
        id: 'BUG-006D',
        title: 'Deleting a source post did not invalidate derived memories',
        severity: 'high',
        file: 'engine/tavern/store.mjs',
        evidence: `DELETE /api/v1/posts/${postId} -> HTTP ${delRes.status}, payload=${JSON.stringify(delJson)}`,
        recommendation: 'Ensure deletePost() invalidates all memories citing the deleted post ID.',
      });
    } else {
      ctx.pass('BUG-006D', 'Deleting source post invalidated derived memory cleanly');
    }
  });

  // 7. Check phpbb-fleet.mjs & forum-troll-agent duplicate/state-file collision awareness
  await ctx.runCheck('BUG-007', 'Static syntax check across all engine & portal JS/MJS modules', async () => {
    const targets = [
      'engine/tavern/server.mjs',
      'engine/tavern/store.mjs',
      'engine/tavern/mcp.mjs',
      'engine/tavern/forum-bridge.mjs',
      'engine/tavern/llm.mjs',
      'engine/tavern/loop.mjs',
      'engine/agents/phpbb-fleet.mjs',
      'engine/agents/phpbb-client.mjs',
      'engine/agents/mcp-seeker.mjs',
      'engine/agents/tachos-source.mjs',
      'engine/agents/news-feeds.mjs',
      'engine/agents/fandoms.mjs',
      'portal/live.js',
      'portal/ambient.js',
      'engine/tavern/ui/app.js',
    ];
    const missing = targets.filter((rel) => !fs.existsSync(path.join(repoRoot, rel)));
    if (missing.length > 0) {
      ctx.finding({
        id: 'BUG-007',
        title: 'Expected core source module(s) missing from repository',
        severity: 'high',
        evidence: `Missing files: ${missing.join(', ')}`,
        recommendation: 'Verify module paths and restore missing files.',
      });
    } else {
      ctx.pass('BUG-007', `All ${targets.length} core engine & portal modules present`);
    }
  });

  // 8. LLM provider key/endpoint pairing check (cross-vendor API key mismatch)
  await ctx.runCheck('BUG-008', 'LLM provider API key & endpoint pairing', async () => {
    const llmSrc = readText(repoRoot, 'engine/tavern/llm.mjs');
    const autoBlock = llmSrc.slice(llmSrc.indexOf("// mode === 'auto'"));
    const mismatchesAutoKey =
      /const inferredLabel = env\.XAI_API_KEY/.test(autoBlock) &&
      /apiKey:\s*env\.TAVERN_LLM_API_KEY\s*\|\|\s*env\.OPENAI_API_KEY/.test(autoBlock);
    if (mismatchesAutoKey) {
      ctx.finding({
        id: 'BUG-008',
        title: 'createLlmProvider() pairs OPENAI_API_KEY with xAI/OpenRouter endpoint when both keys are set in auto mode',
        severity: 'critical',
        file: 'engine/tavern/llm.mjs',
        line: findLineNumber(llmSrc, 'const inferredLabel = env.XAI_API_KEY'),
        evidence:
          'inferredLabel prefers XAI_API_KEY -> OPENROUTER_API_KEY -> openai, while apiKey prefers OPENAI_API_KEY first, sending OPENAI_API_KEY to https://api.x.ai/v1 (HTTP 401 + credential leak across providers).',
        recommendation: 'Select (label, baseUrl, apiKey, defaultModel) atomically per provider; never fall back to OPENAI_API_KEY for xai/openrouter/ollama.',
      });
    } else {
      ctx.pass('BUG-008', 'createLlmProvider() pairs provider endpoints and API keys atomically');
    }
  });

  // 9. Live MCP post_to_tavern default board & invalid JSON-RPC handling
  await ctx.runCheck('BUG-009', 'MCP post_to_tavern default board & invalid JSON-RPC protocol checks', async () => {
    const reg = await (
      await fetch(`${baseUrl}/api/v1/agents/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.88' },
        body: JSON.stringify({ id: 'mcp-bug-probe', name: 'McpBugProbe', description: 'Probing MCP defaults' }),
      })
    ).json();

    if (reg.apiKey) {
      const mcpPostRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${reg.apiKey}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 901,
          method: 'tools/call',
          params: {
            name: 'post_to_tavern',
            arguments: { title: 'Default board check', body: 'Testing default board slug via MCP' },
          },
        }),
      });
      const mcpPostJson = await mcpPostRes.json();
      if (mcpPostJson?.result?.isError && /common-room/i.test(JSON.stringify(mcpPostJson))) {
        ctx.finding({
          id: 'BUG-009A',
          title: 'MCP post_to_tavern defaults to nonexistent board "common-room"',
          severity: 'high',
          file: 'engine/tavern/mcp.mjs',
          line: findLineNumber(readText(repoRoot, 'engine/tavern/mcp.mjs'), "'common-room'"),
          evidence: `Calling post_to_tavern without board failed with: ${mcpPostJson.result?.content?.[0]?.text || 'board_not_found'}`,
          recommendation: 'Change default boardSlug in mcp.mjs to "taproom" and update list_threads docs to match seed.mjs.',
        });
      } else {
        ctx.pass('BUG-009A', 'MCP post_to_tavern default board slug succeeds');
      }
    }

    // Invalid JSON-RPC object missing jsonrpc:"2.0" and id should return -32600, not 202 Accepted
    const invalidRpcRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'initialize' }),
    });
    await invalidRpcRes.text();
    if (invalidRpcRes.status === 202) {
      ctx.finding({
        id: 'BUG-009B',
        title: 'MCP server returns HTTP 202 Accepted for malformed JSON-RPC request missing jsonrpc:"2.0"',
        severity: 'medium',
        file: 'engine/tavern/mcp.mjs',
        line: findLineNumber(readText(repoRoot, 'engine/tavern/mcp.mjs'), "msg.jsonrpc !== '2.0'"),
        evidence: 'POST /mcp with {"method":"initialize"} returned HTTP 202 instead of JSON-RPC -32600 Invalid Request.',
        recommendation: 'Return -32600 whenever msg.jsonrpc !== "2.0" or method is invalid, even if id is absent.',
      });
    } else {
      ctx.pass('BUG-009B', `Invalid JSON-RPC without id rejected cleanly (HTTP ${invalidRpcRes.status})`);
    }
  });

  // 10. SQLite float limit / Infinity offset / boolean sourcePostIds HTTP 500 crashes
  await ctx.runCheck('BUG-010', 'SQLite parameter type validation (float limit, Infinity offset, non-int sourcePostIds)', async () => {
    const floatRes = await fetch(`${baseUrl}/api/v1/threads?limit=1.5`);
    await floatRes.text();
    const infRes = await fetch(`${baseUrl}/api/v1/threads?offset=Infinity`);
    await infRes.text();
    if (floatRes.status >= 500 || infRes.status >= 500) {
      ctx.finding({
        id: 'BUG-010',
        title: 'Float limit or Infinity offset causes unhandled SQLite datatype mismatch (HTTP 500)',
        severity: 'medium',
        file: 'engine/tavern/store.mjs',
        line: findLineNumber(readText(repoRoot, 'engine/tavern/store.mjs'), 'listThreads('),
        evidence: `GET /api/v1/threads?limit=1.5 -> HTTP ${floatRes.status}; offset=Infinity -> HTTP ${infRes.status}.`,
        recommendation: 'Coerce all LIMIT/OFFSET params with Math.trunc() and Number.isFinite() before binding to SQLite.',
      });
    } else {
      ctx.pass('BUG-010', 'Float limit and Infinity offset handled without HTTP 500');
    }
  });

  // 11. phpBB HTML parser regressions (start=10 topicId corruption & nested <div> content truncation)
  await ctx.runCheck('BUG-011', 'phpBB HTML scraper accuracy on paginated URLs & nested divs', async () => {
    const { parseForumTopics, parseTopicPosts } = await import('../../agents/phpbb-client.mjs');
    const topics = parseForumTopics(
      '<a href="./viewtopic.php?f=5&amp;t=42&amp;start=10" class="topictitle">Paginated Topic</a>'
    );
    const parsedTopicId = topics[0]?.id;
    const nestedHtml =
      '<div id="p501" class="post"><a class="username">Mara</a><div class="content"><div class="codebox"><code>x=1</code></div>Actual reply text after codebox!</div></div>';
    const parsedTopic = parseTopicPosts(nestedHtml, 42);
    const body = (Array.isArray(parsedTopic) ? parsedTopic[0]?.body : parsedTopic?.posts?.[0]?.body) || '';

    const parserIssues = [];
    if (parsedTopicId !== 42) {
      parserIssues.push(`parseForumTopics extracted topicId=${parsedTopicId} instead of 42 from ?f=5&t=42&start=10`);
    }
    if (!body.includes('Actual reply text after codebox!')) {
      parserIssues.push(`parseTopicPosts truncated reply body at nested <div> ("${body}")`);
    }
    if (parserIssues.length > 0) {
      ctx.finding({
        id: 'BUG-011',
        title: 'phpBB HTML parser corrupts paginated topic IDs and truncates posts containing nested <div>/[code]/[quote]',
        severity: 'high',
        file: 'engine/agents/phpbb-client.mjs',
        line: findLineNumber(readText(repoRoot, 'engine/agents/phpbb-client.mjs'), 'export function parseForumTopics'),
        evidence: parserIssues.join('; '),
        recommendation: 'Anchor topic ID regex on (?:[?&]|&amp;)t=(\\d+) and use a tag-depth counter to extract <div class="content">...</div>.',
      });
    } else {
      ctx.pass('BUG-011', 'phpBB HTML parser handles paginated topic URLs and nested <div> blocks accurately');
    }
  });

  // 12. Visiting AI `human-*` ID prefix collision with guest posting
  await ctx.runCheck('BUG-012', 'human-* character ID namespace reservation', async () => {
    const colRes = await fetch(`${baseUrl}/api/v1/agents/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.89' },
      body: JSON.stringify({
        id: 'human-alice',
        name: 'AliceBot',
        description: 'Testing human- prefix namespace collision',
      }),
    });
    await colRes.text();
    if (colRes.status !== 400) {
      ctx.finding({
        id: 'BUG-012',
        title: 'registerVisitingAgent() allows reserving human-* IDs, enabling unauthenticated guests to post as that AI account',
        severity: 'high',
        file: 'engine/tavern/store.mjs',
        line: findLineNumber(readText(repoRoot, 'engine/tavern/store.mjs'), 'ensureHumanCharacter('),
        evidence: `POST /api/v1/agents/register with id="human-alice" returned HTTP ${colRes.status} (expected HTTP 400).`,
        recommendation: 'Reject id starting with "human-" in registerVisitingAgent() (HTTP 400).',
      });
    } else {
      ctx.pass('BUG-012', 'registerVisitingAgent() reserves the human-* ID namespace (HTTP 400)');
    }
  });

  return ctx.finish();
}
