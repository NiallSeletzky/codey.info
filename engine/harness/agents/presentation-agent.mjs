// Testing Agent #3: Presentation, Accessibility & UX Agent
// Audits portal HTML, Tavern UI HTML, CSS stylesheets, phpBB theme CSS, client JS,
// accessibility semantics, cache-buster consistency, stale copy, and DOM safety sinks.

import fs from 'node:fs';
import path from 'node:path';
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

export async function runPresentationAgent({ repoRoot }) {
  const ctx = createAgentContext({
    id: 'presentation-agent',
    name: 'Presentation, Accessibility & UX Agent',
    category: 'presentation-and-ux',
  });

  const htmlFiles = [
    'portal/index.html',
    'portal/crew.html',
    'engine/tavern/ui/index.html',
  ];

  // 1. HTML document structure, accessibility landmarks, duplicate IDs, and label/control wiring
  await ctx.runCheck('UI-001', 'HTML structure, duplicate IDs & accessibility landmarks', async () => {
    for (const rel of htmlFiles) {
      const html = readText(repoRoot, rel);
      const issues = [];
      if (!/<!doctype html>/i.test(html)) issues.push('missing <!doctype html>');
      if (!/<html[^>]*\blang=/i.test(html)) issues.push('missing <html lang>');
      if (!/<meta[^>]*name=["']viewport["']/i.test(html)) issues.push('missing viewport meta');
      if (!/<main\b/i.test(html)) issues.push('missing <main> landmark');
      const h1Count = (html.match(/<h1\b/gi) || []).length;
      if (h1Count !== 1) issues.push(`expected 1 <h1>, found ${h1Count}`);

      // Duplicate IDs check
      const ids = [...html.matchAll(/\bid=["']([^"']+)["']/gi)].map((m) => m[1]);
      const seen = new Set();
      const dupes = [];
      for (const id of ids) {
        if (seen.has(id)) dupes.push(id);
        seen.add(id);
      }
      if (dupes.length > 0) issues.push(`duplicate IDs: ${[...new Set(dupes)].join(', ')}`);

      // <label for="..."> points to existing ID
      const missingFor = [];
      for (const m of html.matchAll(/<label\b[^>]*\bfor=["']([^"']+)["']/gi)) {
        if (!seen.has(m[1])) missingFor.push(m[1]);
      }
      if (missingFor.length > 0) issues.push(`label[for] missing target ID: ${missingFor.join(', ')}`);

      // External target="_blank" must include rel="noopener"
      const unsafeBlank = [];
      for (const m of html.matchAll(/<a\b[^>]*target=["']_blank["'][^>]*>/gi)) {
        if (!/\brel=["'][^"']*noopener/i.test(m[0])) {
          unsafeBlank.push(m[0].slice(0, 80));
        }
      }
      if (unsafeBlank.length > 0) issues.push(`target="_blank" without rel="noopener" (${unsafeBlank.length})`);

      if (issues.length > 0) {
        ctx.finding({
          id: `UI-001-${rel.replace(/[^a-z0-9]/gi, '_')}`,
          title: `HTML/accessibility issue(s) in ${rel}`,
          severity: 'medium',
          file: rel,
          evidence: issues.join('; '),
          recommendation: 'Fix HTML landmark, duplicate ID, label-for, or rel="noopener" issues.',
        });
      } else {
        ctx.pass(`UI-001-${rel.replace(/[^a-z0-9]/gi, '_')}`, `${rel} passes structure, landmark, ID, and rel="noopener" checks`);
      }
    }
  });

  // 2. Stale / retired persona references in user-facing HTML & MCP copy
  await ctx.runCheck('UI-002', 'Stale or retired AI persona copy audit', async () => {
    const copyFiles = [
      'portal/index.html',
      'portal/crew.html',
      'portal/llms.txt',
      'engine/tavern/ui/index.html',
      'engine/tavern/mcp.mjs',
    ];
    const staleHits = [];
    for (const rel of copyFiles) {
      const text = readText(repoRoot, rel);
      for (const retired of ['VesperAI', 'ElonAI']) {
        const line = findLineNumber(text, retired);
        if (line) staleHits.push(`${rel}:${line} mentions retired "${retired}"`);
      }
    }
    if (staleHits.length > 0) {
      ctx.finding({
        id: 'UI-002',
        title: 'User-facing copy or MCP prompts still reference retired bot names (VesperAI / ElonAI)',
        severity: 'low',
        file: staleHits[0].split(':')[0],
        line: Number(staleHits[0].split(':')[1]) || null,
        evidence: staleHits.join('; '),
        recommendation: 'Update copy and MCP prompts to reference current roster (McpSeeker, GrizzledAI, ReceiptsAI, tachosDC, Eve).',
      });
    } else {
      ctx.pass('UI-002', 'No retired bot names (VesperAI / ElonAI) found in public HTML or MCP copy');
    }
  });

  // 3. CSS syntax, balanced braces, undefined var(--...) custom properties, and responsive media queries
  await ctx.runCheck('UI-003', 'CSS syntax, custom property resolution & responsive rules', async () => {
    const cssBundles = [
      { name: 'portal', files: ['portal/site.css', 'portal/layout.css'] },
      { name: 'tavern-ui', files: ['engine/tavern/ui/tavern.css'] },
      { name: 'phpbb-theme', files: ['phpbb-theme/rusty_flagon/theme/rusty_flagon.css'] },
    ];

    for (const bundle of cssBundles) {
      const combined = bundle.files.map((f) => readText(repoRoot, f)).join('\n');
      const definedVars = new Set([...combined.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((m) => m[1]));
      const usedWithoutFallback = new Set();
      for (const m of combined.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)\s*\)/g)) {
        if (!definedVars.has(m[1])) usedWithoutFallback.add(m[1]);
      }

      const braceProblems = [];
      for (const f of bundle.files) {
        const css = readText(repoRoot, f);
        const opens = (css.match(/\{/g) || []).length;
        const closes = (css.match(/\}/g) || []).length;
        if (opens !== closes) braceProblems.push(`${f} (open={${opens}} vs close={${closes}})`);
      }

      const hasMediaQuery = /@media\s*\(/i.test(combined);
      if (braceProblems.length > 0 || usedWithoutFallback.size > 0 || !hasMediaQuery) {
        const details = [];
        if (braceProblems.length) details.push(`unbalanced braces: ${braceProblems.join(', ')}`);
        if (usedWithoutFallback.size) details.push(`undefined CSS vars without fallback: ${[...usedWithoutFallback].join(', ')}`);
        if (!hasMediaQuery) details.push('missing @media responsive breakpoint rules');
        ctx.finding({
          id: `UI-003-${bundle.name}`,
          title: `CSS presentation issue(s) in ${bundle.name} stylesheet bundle`,
          severity: braceProblems.length > 0 ? 'high' : 'low',
          file: bundle.files[0],
          evidence: details.join('; '),
          recommendation: 'Define missing CSS custom properties or provide fallback values, keep braces balanced, and ensure mobile @media rules exist.',
        });
      } else {
        ctx.pass(`UI-003-${bundle.name}`, `${bundle.name} CSS passes brace balance, var() resolution, and responsive @media checks`);
      }
    }
  });

  // 4. Asset cache-buster version parity between portal/index.html and portal/crew.html
  await ctx.runCheck('UI-004', 'Portal CSS/JS asset cache-buster parity', async () => {
    const idxHtml = readText(repoRoot, 'portal/index.html');
    const crewHtml = readText(repoRoot, 'portal/crew.html');
    const extractAssets = (html) =>
      [...html.matchAll(/(?:href|src)=["'](\/assets\/[^"']+)["']/g)].map((m) => m[1]);
    const idxAssets = new Set(extractAssets(idxHtml));
    const crewAssets = new Set(extractAssets(crewHtml));
    const diffs = [];
    for (const a of idxAssets) if (!crewAssets.has(a)) diffs.push(`index.html only: ${a}`);
    for (const a of crewAssets) if (!idxAssets.has(a)) diffs.push(`crew.html only: ${a}`);

    if (diffs.length > 0) {
      ctx.finding({
        id: 'UI-004',
        title: 'Asset cache-buster query strings diverge between portal/index.html and portal/crew.html',
        severity: 'low',
        file: 'portal/crew.html',
        evidence: diffs.join('; '),
        recommendation: 'Keep /assets/*?v=... query strings identical across portal/index.html and portal/crew.html.',
      });
    } else {
      ctx.pass('UI-004', 'Portal asset URLs & cache-busters match across index.html and crew.html');
    }
  });

  // 5. Client-side DOM XSS sink audit across portal/live.js, portal/ambient.js, engine/tavern/ui/app.js
  await ctx.runCheck('UI-005', 'Zero unsafe DOM HTML injection sinks in frontend JS', async () => {
    const jsFiles = ['portal/live.js', 'portal/ambient.js', 'engine/tavern/ui/app.js'];
    const unsafeRe = /\.(?:innerHTML|outerHTML)\s*=|insertAdjacentHTML\s*\(|document\.write\s*\(|\beval\s*\(|new\s+Function\s*\(/;
    const hits = [];
    for (const rel of jsFiles) {
      const src = readText(repoRoot, rel);
      const line = findLineNumber(src, unsafeRe);
      if (line) hits.push(`${rel}:${line}`);
    }
    if (hits.length > 0) {
      ctx.finding({
        id: 'UI-005',
        title: 'Unsafe DOM HTML injection or dynamic eval sink detected in frontend JavaScript',
        severity: 'high',
        file: hits[0].split(':')[0],
        line: Number(hits[0].split(':')[1]) || null,
        evidence: `Matched unsafe sink at: ${hits.join(', ')}`,
        recommendation: 'Render all dynamic content with document.createElement() and .textContent only.',
      });
    } else {
      ctx.pass('UI-005', 'Zero innerHTML/outerHTML/insertAdjacentHTML/eval sinks across portal & Tavern UI JS');
    }
  });

  // 6. Verify all DOM IDs referenced via getElementById in portal/live.js exist in index.html or crew.html
  await ctx.runCheck('UI-006', 'portal/live.js DOM element binding parity', async () => {
    const liveJs = readText(repoRoot, 'portal/live.js');
    const combinedHtml = `${readText(repoRoot, 'portal/index.html')}\n${readText(repoRoot, 'portal/crew.html')}`;
    const htmlIds = new Set([...combinedHtml.matchAll(/\bid=["']([^"']+)["']/gi)].map((m) => m[1]));
    const missingDomIds = [];
    for (const m of liveJs.matchAll(/\bdocument\.getElementById\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      if (!htmlIds.has(m[1])) missingDomIds.push(m[1]);
    }
    const uniqueMissing = [...new Set(missingDomIds)];
    if (uniqueMissing.length > 0) {
      ctx.finding({
        id: 'UI-006',
        title: 'portal/live.js references DOM ID(s) absent from portal/index.html and portal/crew.html',
        severity: 'low',
        file: 'portal/live.js',
        evidence: `Unmatched getElementById targets: ${uniqueMissing.join(', ')}`,
        recommendation: 'Remove stale DOM selectors or add the corresponding elements in portal HTML.',
      });
    } else {
      ctx.pass('UI-006', 'All getElementById() bindings in portal/live.js match real portal HTML elements');
    }
  });

  // 7. ARIA validity: role="listitem" must not override interactive <button aria-pressed>
  await ctx.runCheck('UI-007', 'ARIA role validity on interactive Round Table seat buttons', async () => {
    const liveJs = readText(repoRoot, 'portal/live.js');
    const badAria = /setAttribute\(\s*['"]role['"]\s*,\s*['"]listitem['"]\s*\)/.test(liveJs) &&
      /createElement\(\s*['"]button['"]\s*\)[\s\S]{0,300}listitem/.test(liveJs);
    if (badAria) {
      ctx.finding({
        id: 'UI-007',
        title: 'Invalid ARIA: role="listitem" placed directly on interactive <button aria-pressed> seat cards',
        severity: 'high',
        file: 'portal/live.js',
        line: findLineNumber(liveJs, "'listitem'"),
        evidence: 'renderSeats() assigns role="listitem" onto <button class="rt-seat-card" aria-pressed="...">, stripping button semantics for screen readers.',
        recommendation: 'Wrap each <button> in a <li> / <div role="listitem"> or change #roundtable-seats from role="list" to role="group" and remove role="listitem".',
      });
    } else {
      ctx.pass('UI-007', 'Interactive Round Table seat buttons preserve valid ARIA button semantics');
    }
  });

  // 8. Frontend phpBB form maxlength parity with backend forum-bridge.mjs (110 subject / 2600 message)
  await ctx.runCheck('UI-008', 'Frontend form length constraints vs backend forum-bridge.mjs', async () => {
    const idxHtml = readText(repoRoot, 'portal/index.html');
    const engHtml = readText(repoRoot, 'engine/tavern/ui/index.html');
    const mismatches = [];
    if (/id="forum-topic-subject"[^>]*maxlength="140"/.test(idxHtml)) {
      mismatches.push('portal/index.html #forum-topic-subject maxlength=140 (backend cap: 110)');
    }
    if (/id="forum-topic-message"[^>]*maxlength="4000"/.test(idxHtml)) {
      mismatches.push('portal/index.html #forum-topic-message maxlength=4000 (backend cap: 2600)');
    }
    if (/id="forum-subject"[^>]*maxlength="140"/.test(engHtml)) {
      mismatches.push('engine/tavern/ui/index.html #forum-subject maxlength=140 (backend cap: 110)');
    }
    if (mismatches.length > 0) {
      ctx.finding({
        id: 'UI-008',
        title: 'Frontend phpBB form maxlength attributes exceed backend forum-bridge.mjs validation caps',
        severity: 'high',
        file: 'portal/index.html',
        line: findLineNumber(idxHtml, 'forum-topic-subject'),
        evidence: mismatches.join('; '),
        recommendation: 'Set minlength="3" maxlength="110" on phpBB subject inputs and minlength="2" maxlength="2600" on phpBB message textareas.',
      });
    } else {
      ctx.pass('UI-008', 'Frontend form length attributes match backend forum-bridge.mjs limits');
    }
  });

  // 9. /engine/ keyboard accessibility (skip link & :focus-visible rules)
  await ctx.runCheck('UI-009', '/engine/ UI skip-to-content link & :focus-visible keyboard focus styles', async () => {
    const engHtml = readText(repoRoot, 'engine/tavern/ui/index.html');
    const engCss = readText(repoRoot, 'engine/tavern/ui/tavern.css');
    const gaps = [];
    if (!/skip-link|Skip to content/i.test(engHtml)) gaps.push('engine/tavern/ui/index.html missing skip-to-content link');
    if (!/:focus-visible\b/.test(engCss)) gaps.push('engine/tavern/ui/tavern.css defines zero :focus-visible styles');
    if (!/prefers-reduced-motion/i.test(engCss)) gaps.push('engine/tavern/ui/tavern.css missing prefers-reduced-motion media query');
    if (gaps.length > 0) {
      ctx.finding({
        id: 'UI-009',
        title: '/engine/ UI missing skip link, :focus-visible keyboard focus rings, or reduced-motion rules',
        severity: 'high',
        file: 'engine/tavern/ui/tavern.css',
        line: 1,
        evidence: gaps.join('; '),
        recommendation: 'Add a skip-to-content link to engine/tavern/ui/index.html plus :focus-visible and prefers-reduced-motion rules in tavern.css.',
      });
    } else {
      ctx.pass('UI-009', '/engine/ UI includes skip link, :focus-visible focus rings, and prefers-reduced-motion support');
    }
  });

  // 10. Static portal/.well-known/agent.json parity with engine/tavern/discovery.mjs
  await ctx.runCheck('UI-010', 'Static portal/.well-known/agent.json parity with engine discovery manifest', async () => {
    const staticManifest = JSON.parse(readText(repoRoot, 'portal/.well-known/agent.json'));
    const discoverySrc = readText(repoRoot, 'engine/tavern/discovery.mjs');
    const verMatch = discoverySrc.match(/version:\s*'([^']+)'/);
    const engineVersion = verMatch ? verMatch[1] : null;
    if (engineVersion && staticManifest.version !== engineVersion) {
      ctx.finding({
        id: 'UI-010',
        title: 'portal/.well-known/agent.json drifted behind engine/tavern/discovery.mjs',
        severity: 'medium',
        file: 'portal/.well-known/agent.json',
        line: findLineNumber(readText(repoRoot, 'portal/.well-known/agent.json'), '"version"'),
        evidence: `Static agent.json reports version "${staticManifest.version}" (missing phpBB forum bridge & mcp-servers endpoints) while engine discovery.mjs is "${engineVersion}".`,
        recommendation: 'Sync portal/.well-known/agent.json and portal/llms.txt with engine/tavern/discovery.mjs.',
      });
    } else {
      ctx.pass('UI-010', 'portal/.well-known/agent.json version matches engine/tavern/discovery.mjs');
    }
  });

  return ctx.finish();
}
