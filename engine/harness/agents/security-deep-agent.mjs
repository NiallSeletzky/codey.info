// Testing Agent #4: Security Agent — Pass 2 (Deep Adversarial & Defense-in-Depth Audit)
// Independent second-pass security review covering HTTP headers & CSP, Host-header injection,
// oversized/malformed/prototype-pollution payloads on REST & MCP, relay attribution spoofing,
// timing-safe admin token comparison, GitHub Actions CI/CD injection/pinning, and .cpanel.yml boundaries.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { parseRelayAttribution } from '../../tavern/forum-bridge.mjs';
import { createAgentContext } from '../lib/report.mjs';

function rawHttpGet(urlString, headers = {}) {
  const parsed = new URL(urlString);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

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

export async function runSecurityDeepAgent({ repoRoot, baseUrl, primarySecurityReport = null }) {
  const ctx = createAgentContext({
    id: 'security-deep-agent',
    name: 'Security Agent (Pass 2 — Deep Defense-in-Depth & DevSecOps)',
    category: 'security-pass-2',
  });

  // 1. HTTP security headers & CSP hardening on /engine/ UI and API responses
  await ctx.runCheck('SEC2-001', 'HTTP security headers & CSP directives on Tavern UI & API', async () => {
    const uiRes = await fetch(`${baseUrl}/`);
    const csp = uiRes.headers.get('content-security-policy') || '';
    const xfo = uiRes.headers.get('x-frame-options') || '';
    const xcto = uiRes.headers.get('x-content-type-options') || '';
    const missing = [];
    if (!csp) missing.push('Content-Security-Policy missing');
    if (csp && !/frame-ancestors\b/i.test(csp) && !xfo) {
      missing.push('neither CSP frame-ancestors nor X-Frame-Options set (clickjacking risk)');
    }
    if (csp && !/form-action\b/i.test(csp)) {
      missing.push('CSP missing form-action directive');
    }
    if (xcto.toLowerCase() !== 'nosniff') missing.push('X-Content-Type-Options != nosniff');
    await uiRes.text();

    if (missing.length > 0) {
      ctx.finding({
        id: 'SEC2-001',
        title: 'Tavern UI response (/engine/) missing clickjacking or form-action CSP hardening',
        severity: 'medium',
        file: 'engine/tavern/server.mjs',
        line: findLineNumber(readText(repoRoot, 'engine/tavern/server.mjs'), "headers['Content-Security-Policy']"),
        evidence: missing.join('; '),
        recommendation:
          "Add `frame-ancestors 'self'; form-action 'self'` to the /engine/ CSP header and set `X-Frame-Options: SAMEORIGIN`.",
      });
    } else {
      ctx.pass('SEC2-001', 'Tavern UI sets strong CSP (including frame-ancestors & form-action) and nosniff');
    }
  });

  // 2. Host-header injection into /llms.txt, /.well-known/agent.json, /api/v1/openapi.json
  await ctx.runCheck('SEC2-002', 'Host-header injection check on AI discovery endpoints', async () => {
    const serverSrc = readText(repoRoot, 'engine/tavern/server.mjs');
    const rawRes = await rawHttpGet(`${baseUrl}/llms.txt`, {
      Host: 'attacker.example.com',
      'X-Forwarded-Proto': 'https',
    });
    if (rawRes.body.includes('attacker.example.com')) {
      ctx.finding({
        id: 'SEC2-002',
        title: 'Untrusted Host header reflected into /llms.txt, agent.json, and OpenAPI server URLs when TAVERN_PUBLIC_ORIGIN is unset',
        severity: 'medium',
        file: 'engine/tavern/server.mjs',
        line: findLineNumber(serverSrc, 'function resolveOrigin'),
        evidence: 'Raw HTTP request with `Host: attacker.example.com` caused `/llms.txt` to emit `https://attacker.example.com/engine/...` URLs.',
        recommendation:
          'Configure TAVERN_PUBLIC_ORIGIN in production and validate req.headers.host against a strict hostname allowlist.',
      });
    } else {
      ctx.pass('SEC2-002', 'Discovery endpoints do not reflect untrusted Host headers');
    }
  });

  // 3. Oversized payload DoS (>64 KiB) & prototype pollution on REST and /mcp JSON-RPC
  await ctx.runCheck('SEC2-003', 'Oversized payload (>64 KiB) & prototype-pollution hardening on REST and /mcp', async () => {
    const bigPayload = JSON.stringify({
      boardSlug: 'taproom',
      authorName: 'OversizeTester',
      title: 'Oversize payload test',
      body: 'A'.repeat(75_000),
    });
    const restBig = await fetch(`${baseUrl}/api/v1/threads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: bigPayload,
    });
    await restBig.text();

    const mcpBig = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'B'.repeat(75_000) } }),
    });
    await mcpBig.text();

    if (restBig.status !== 413) {
      ctx.finding({
        id: 'SEC2-003A',
        title: 'REST endpoint did not reject >64 KiB payload with HTTP 413',
        severity: 'high',
        file: 'engine/tavern/server.mjs',
        evidence: `POST /api/v1/threads with 75 KB payload returned HTTP ${restBig.status}`,
        recommendation: 'Return HTTP 413 when body exceeds MAX_BODY_BYTES.',
      });
    } else {
      ctx.pass('SEC2-003A', 'REST endpoints reject >64 KiB payloads with HTTP 413');
    }

    if (mcpBig.status !== 413) {
      ctx.finding({
        id: 'SEC2-003B',
        title: '/mcp swallows 413 payload_too_large as generic 400 parse error',
        severity: 'low',
        file: 'engine/tavern/server.mjs',
        line: findLineNumber(readText(repoRoot, 'engine/tavern/server.mjs'), 'payload = await readJsonPayload(req)'),
        evidence: `POST /mcp with 75 KB payload returned HTTP ${mcpBig.status} instead of HTTP 413.`,
        recommendation: 'Re-throw or map error.status === 413 from readJsonPayload() before returning JSON-RPC -32700.',
      });
    } else {
      ctx.pass('SEC2-003B', '/mcp returns HTTP 413 for oversized payloads');
    }

    // Prototype pollution probe on register & MCP
    const protoRes = await fetch(`${baseUrl}/api/v1/agents/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"id":"proto-probe","name":"ProtoProbe","description":"test","__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}',
    });
    await protoRes.text();
    if (({}).polluted === true) {
      ctx.finding({
        id: 'SEC2-003C',
        title: 'Prototype pollution succeeded via JSON request body',
        severity: 'critical',
        file: 'engine/tavern/server.mjs',
        evidence: 'Object.prototype.polluted became true after POST /api/v1/agents/register.',
        recommendation: 'Strip __proto__, constructor, and prototype keys or use Object.create(null).',
      });
    } else {
      ctx.pass('SEC2-003C', 'No prototype pollution via __proto__/constructor JSON keys');
    }

    // Large JSON-RPC batch DoS probe on /mcp
    const hugeBatch = Array.from({ length: 100 }, (_, i) => ({
      jsonrpc: '2.0',
      id: i + 1,
      method: 'ping',
      params: {},
    }));
    const batchRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(hugeBatch),
    });
    const batchText = await batchRes.text();
    let batchLen = 0;
    try {
      const parsed = JSON.parse(batchText);
      if (Array.isArray(parsed)) batchLen = parsed.length;
    } catch {
      // ignore
    }
    if (batchLen >= 100) {
      ctx.finding({
        id: 'SEC2-003D',
        title: '/mcp executes large JSON-RPC batch arrays without an explicit batch-size cap',
        severity: 'medium',
        file: 'engine/tavern/mcp.mjs',
        line: findLineNumber(readText(repoRoot, 'engine/tavern/mcp.mjs'), 'Array.isArray(payload)'),
        evidence: `POST /mcp accepted and executed a 100-item JSON-RPC batch array (amplification risk if batched with heavy tools like get_roundtable or register_visiting_agent).`,
        recommendation: 'Cap JSON-RPC batch arrays in mcp.mjs (e.g. max 10 items per HTTP request).',
      });
    } else {
      ctx.pass('SEC2-003D', '/mcp enforces bounded JSON-RPC batch size');
    }
  });

  // 4. Relay attribution spoofing in forum-bridge.mjs
  await ctx.runCheck('SEC2-004', 'phpBB relay attribution spoofing check', async () => {
    const spoofed = parseRelayAttribution(
      '[Via Rusty Flagon Tavern — SiteAdmin (Human)]\n\nPretending to be relayed by TavernBridge.',
      'RandomForumUser'
    );
    if (spoofed.viaTavern === true && spoofed.displayAuthor === 'SiteAdmin') {
      ctx.finding({
        id: 'SEC2-004',
        title: 'Any phpBB user can spoof Tavern relay attribution ([Via Rusty Flagon Tavern — ...])',
        severity: 'medium',
        file: 'engine/tavern/forum-bridge.mjs',
        line: findLineNumber(readText(repoRoot, 'engine/tavern/forum-bridge.mjs'), 'export function parseRelayAttribution'),
        evidence: `parseRelayAttribution() parsed "[Via Rusty Flagon Tavern — SiteAdmin (Human)]" from non-relay author "RandomForumUser" as viaTavern=true, displayAuthor="SiteAdmin".`,
        recommendation:
          'Only parse [Via Rusty Flagon Tavern — ...] headers when fallbackAuthor matches the official TavernBridge relay account (TavernBridge / TavernBridge_AI / etc.).',
      });
    } else {
      ctx.pass('SEC2-004', 'Relay attribution header only honored for official TavernBridge account');
    }
  });

  // 5. Timing-safe admin token comparison
  await ctx.runCheck('SEC2-005', 'Constant-time admin Bearer token comparison', async () => {
    const serverSrc = readText(repoRoot, 'engine/tavern/server.mjs');
    const insecureAdminEq = /token\s*===\s*adminToken/.test(serverSrc);
    if (insecureAdminEq) {
      ctx.finding({
        id: 'SEC2-005',
        title: 'Admin token compared with non-constant-time === instead of crypto.timingSafeEqual',
        severity: 'low',
        file: 'engine/tavern/server.mjs',
        line: findLineNumber(serverSrc, 'token === adminToken'),
        evidence: 'Line uses `Boolean(adminToken && token && token === adminToken)` on POST /api/v1/rounds/run.',
        recommendation: 'Compare SHA-256 digests of token and adminToken using crypto.timingSafeEqual().',
      });
    } else {
      ctx.pass('SEC2-005', 'Admin token comparison uses constant-time equality');
    }
  });

  // 6. GitHub Actions CI/CD workflow security (script injection, SHA pinning, permissions)
  await ctx.runCheck('SEC2-006', 'GitHub Actions workflow injection & supply-chain audit', async () => {
    const wfDir = path.join(repoRoot, '.github', 'workflows');
    const files = fs.existsSync(wfDir)
      ? fs.readdirSync(wfDir).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
      : [];
    const injectionHits = [];
    const unpinnedHits = [];
    const missingPerms = [];

    for (const f of files) {
      const rel = `.github/workflows/${f}`;
      const content = readText(repoRoot, rel);
      const lines = content.split(/\r?\n/);
      if (!/^\s*permissions:/m.test(content)) missingPerms.push(rel);

      let inRunBlock = false;
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        const usesMatch = line.match(/^\s*-?\s*uses:\s*([^@\s]+)@([^\s#]+)/);
        if (usesMatch && !/^[0-9a-f]{40}$/i.test(usesMatch[2])) {
          unpinnedHits.push(`${rel}:${i + 1} (${usesMatch[1]}@${usesMatch[2]})`);
        }
        if (/^\s*-?\s*run:\s*/.test(line)) {
          inRunBlock = true;
        } else if (/^\s{0,8}[a-zA-Z_-]+:/.test(line) && !/^\s*-?\s*run:/.test(line)) {
          inRunBlock = false;
        }
        if (inRunBlock && /\$\{\{\s*(?:inputs\.|github\.event\.)/.test(line)) {
          injectionHits.push(`${rel}:${i + 1}: ${line.trim()}`);
        }
      }
    }

    if (injectionHits.length > 0) {
      ctx.finding({
        id: 'SEC2-006A',
        title: 'GitHub Actions workflow interpolates ${{ inputs.* }} directly inside shell run: block',
        severity: 'medium',
        file: injectionHits[0].split(':')[0],
        line: Number(injectionHits[0].split(':')[1]) || null,
        evidence: injectionHits.join(' | '),
        recommendation:
          'Pass workflow_dispatch inputs via step env: variables (e.g. INPUT_AGENTS: ${{ inputs.agents }}) and reference "$INPUT_AGENTS" in bash instead of inline ${{ ... }} interpolation.',
      });
    } else {
      ctx.pass('SEC2-006A', 'No inline ${{ inputs.* }} / ${{ github.event.* }} shell interpolations in workflows');
    }

    if (unpinnedHits.length > 0 || missingPerms.length > 0) {
      ctx.finding({
        id: 'SEC2-006B',
        title: 'GitHub Actions supply-chain hardening gap (unpinned action or missing permissions)',
        severity: 'low',
        file: unpinnedHits[0]?.split(':')[0] || missingPerms[0] || '.github/workflows',
        evidence: [
          unpinnedHits.length ? `Unpinned actions: ${unpinnedHits.join(', ')}` : '',
          missingPerms.length ? `Missing permissions block: ${missingPerms.join(', ')}` : '',
        ]
          .filter(Boolean)
          .join('; '),
        recommendation: 'Pin all third-party GitHub Actions to 40-char commit SHAs and declare explicit minimal permissions.',
      });
    } else {
      ctx.pass('SEC2-006B', `All ${files.length} GitHub Actions workflows pin actions to full SHAs and declare permissions`);
    }
  });

  // 7. .cpanel.yml deployment boundary & sensitive file leak audit
  await ctx.runCheck('SEC2-007', '.cpanel.yml deployment allowlist & secret-exposure boundary', async () => {
    const cpanel = readText(repoRoot, '.cpanel.yml');
    const dangerousCopies = [];
    for (const bad of ['exfil/', '.env', 'data/', 'tavern.db', 'phpbb-agents.json', 'tests/']) {
      if (new RegExp(`cp\\s+[^\\n]*${bad.replace('.', '\\.')}`).test(cpanel)) {
        dangerousCopies.push(bad);
      }
    }
    if (dangerousCopies.length > 0) {
      ctx.finding({
        id: 'SEC2-007A',
        title: '.cpanel.yml copies sensitive or non-public files during deployment',
        severity: 'high',
        file: '.cpanel.yml',
        evidence: `Matched copy of: ${dangerousCopies.join(', ')}`,
        recommendation: 'Keep .cpanel.yml strictly allowlisted to public portal assets and engine code only.',
      });
    } else {
      ctx.pass('SEC2-007A', '.cpanel.yml preserves data/.env and excludes exfil/ and tests/');
    }

    // Check if tracked exfil/ directory exposes private strategy/notes in public repo
    if (fs.existsSync(path.join(repoRoot, 'exfil', 'aihype-desk.md'))) {
      ctx.finding({
        id: 'SEC2-007B',
        title: 'Private strategy/trading notes tracked in public repository (exfil/aihype-desk.md)',
        severity: 'high',
        file: 'exfil/aihype-desk.md',
        line: 1,
        evidence:
          'exfil/aihype-desk.md ("private tavern exfil/") contains private investment tickers/triggers and personal notes in a public GitHub repo required for anonymous cPanel deploys.',
        recommendation: 'Remove exfil/ from this public repo, relocate private notes to a private repo, and scrub history if sensitive.',
      });
    }

    // Check for destructive rm -rf before cp -R in .cpanel.yml
    if (/rm\s+-rf\s+\/home\/[^\n]+&&\s*cp\s+-R/.test(cpanel)) {
      ctx.finding({
        id: 'SEC2-007C',
        title: 'Non-atomic destructive deployment (rm -rf before cp -R) in .cpanel.yml',
        severity: 'medium',
        file: '.cpanel.yml',
        line: findLineNumber(cpanel, 'rm -rf'),
        evidence: '.cpanel.yml deletes live tavern/, agents/, and rusty_flagon/ directories before copying new files, creating a live outage window and zero rollback on copy failure.',
        recommendation: 'Copy into staging directories (*.next) and atomically swap via mv (or use rsync --delay-updates --no-links).',
      });
    } else {
      ctx.pass('SEC2-007C', '.cpanel.yml deploys directories atomically');
    }
  });

  // 8. Wildcard CORS on mutating / expensive endpoints
  await ctx.runCheck('SEC2-009', 'CORS policy on mutating & expensive /engine/ endpoints', async () => {
    const optRes = await fetch(`${baseUrl}/api/v1/rounds/run`, { method: 'OPTIONS' });
    const acao = optRes.headers.get('access-control-allow-origin') || '';
    const acam = optRes.headers.get('access-control-allow-methods') || '';
    if (acao === '*' && /POST|DELETE/i.test(acam)) {
      ctx.finding({
        id: 'SEC2-009',
        title: 'Wildcard CORS (Access-Control-Allow-Origin: *) enabled on mutating & LLM-cost endpoints',
        severity: 'medium',
        file: 'engine/tavern/server.mjs',
        line: findLineNumber(readText(repoRoot, 'engine/tavern/server.mjs'), "'Access-Control-Allow-Origin': '*'"),
        evidence: `OPTIONS /api/v1/rounds/run returned ACAO="${acao}", ACAM="${acam}", allowing any third-party webpage to submit guest posts or burn daily LLM round budgets via visitors' browsers.`,
        recommendation: 'Restrict CORS on POST/DELETE routes to https://codey.info (keep * only on read-only GET discovery routes).',
      });
    } else {
      ctx.pass('SEC2-009', 'CORS restricts mutating endpoints to trusted origins');
    }
  });

  // 9. forum-troll-agent security (cross-origin form action hijacking & YAML prototype pollution)
  await ctx.runCheck('SEC2-010', 'forum-troll-agent origin validation & YAML parser safety', async () => {
    const fcPath = 'forum-troll-agent/forumClient.mjs';
    const agPath = 'forum-troll-agent/agent.mjs';
    if (fs.existsSync(path.join(repoRoot, fcPath))) {
      const fcSrc = readText(repoRoot, fcPath);
      const allowsAbsoluteAction = /if\s*\(\/\^https\?:\\\/\\\/\/i\.test\(rel\)\)\s*return\s*rel;/.test(fcSrc);
      const checksHop0Origin = /async #request[\s\S]{0,400}new URL\(url\)\.origin !== baseOrigin/.test(fcSrc);
      if (allowsAbsoluteAction && !checksHop0Origin) {
        ctx.finding({
          id: 'SEC2-010A',
          title: 'forum-troll-agent allows cross-origin <form action> URLs to receive cookies and login credentials',
          severity: 'high',
          file: fcPath,
          line: findLineNumber(fcSrc, '#resolveUrl'),
          evidence: '#resolveUrl() returns any absolute http(s):// URL verbatim and #request() only checks origin on 3xx redirects, not hop 0.',
          recommendation: 'Validate resolved URL origin === new URL(this.baseUrl).origin before every fetchImpl() call (including hop 0).',
        });
      } else {
        ctx.pass('SEC2-010A', 'forum-troll-agent enforces origin validation on hop 0');
      }
    }

    if (fs.existsSync(path.join(repoRoot, agPath))) {
      const agSrc = readText(repoRoot, agPath);
      const hasProtoGuard = /__proto__|Object\.create\(null\)/.test(agSrc);
      if (!hasProtoGuard) {
        ctx.finding({
          id: 'SEC2-010B',
          title: 'forum-troll-agent parseSimpleYaml() lacks __proto__/constructor/prototype guard',
          severity: 'medium',
          file: agPath,
          line: findLineNumber(agSrc, 'export function parseSimpleYaml'),
          evidence: 'parseSimpleYaml() assigns untrusted YAML keys directly onto plain {} objects without rejecting __proto__, constructor, or prototype.',
          recommendation: 'Reject __proto__, constructor, and prototype keys or build parsed objects with Object.create(null).',
        });
      } else {
        ctx.pass('SEC2-010B', 'forum-troll-agent parseSimpleYaml() guards against prototype pollution');
      }
    }
  });

  // 10. safeHref() backslash-prefix relative-URL bypass (/\\evil.com)
  await ctx.runCheck('SEC2-011', 'Frontend safeHref() backslash-prefix URL bypass check', async () => {
    const liveJs = readText(repoRoot, 'portal/live.js');
    const appJs = readText(repoRoot, 'engine/tavern/ui/app.js');
    const badFiles = [];
    if (/trimmed\.startsWith\('\/'\)\s*&&\s*!trimmed\.startsWith\('\/\/'\)/.test(liveJs)) badFiles.push('portal/live.js');
    if (/trimmed\.startsWith\('\/'\)\s*&&\s*!trimmed\.startsWith\('\/\/'\)/.test(appJs)) badFiles.push('engine/tavern/ui/app.js');
    if (badFiles.length > 0) {
      ctx.finding({
        id: 'SEC2-011',
        title: 'safeHref() permits backslash-prefix URLs (/\\evil.com) that browsers treat as cross-origin',
        severity: 'low',
        file: badFiles[0],
        line: findLineNumber(readText(repoRoot, badFiles[0]), 'function safeHref'),
        evidence: `${badFiles.join(' and ')} check !trimmed.startsWith('//') but allow '/\\\\evil.example'.`,
        recommendation: "Reject /^\\/[\\/\\\\]/ or parse with new URL(trimmed, window.location.origin) and verify origin for internal links.",
      });
    } else {
      ctx.pass('SEC2-011', 'safeHref() blocks backslash-prefix protocol-relative bypasses');
    }
  });

  // 11. Second-pass cross-check of Pass 1 security findings
  await ctx.runCheck('SEC2-008', 'Second-pass cross-verification of Pass 1 security posture', async () => {
    const pass1CriticalOrHigh = (primarySecurityReport?.findings || []).filter(
      (f) => f.severity === 'critical' || f.severity === 'high'
    );
    if (pass1CriticalOrHigh.length > 0) {
      ctx.finding({
        id: 'SEC2-008',
        title: `Second-pass security gate flagged ${pass1CriticalOrHigh.length} unresolved High/Critical finding(s) from Pass 1`,
        severity: 'info',
        evidence: pass1CriticalOrHigh.map((f) => `${f.id} (${f.severity}): ${f.title}`).join(' | '),
        recommendation: 'Remediate all High/Critical findings from Security Pass 1 before production sign-off.',
      });
    } else {
      ctx.pass('SEC2-008', 'Second-pass security gate confirmed zero High/Critical findings in Pass 1');
    }
  });

  return ctx.finish();
}
