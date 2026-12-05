// Shared reporting & assertion primitives for the codey.info Multi-Agent QA & Security Test Harness.

export const SEVERITY_ORDER = Object.freeze({
  critical: 5,
  high: 4,
  medium: 3,
  low: 2,
  info: 1,
});

export function createAgentContext({ id, name, category }) {
  const checks = [];
  const findings = [];
  const startedAt = Date.now();

  function pass(checkId, title, detail = '') {
    checks.push({ id: checkId, title, status: 'pass', detail });
  }

  function finding({
    id: findingId,
    title,
    severity = 'medium',
    file = '',
    line = null,
    evidence = '',
    recommendation = '',
    category: overrideCategory = category,
  }) {
    const normSev = Object.hasOwn(SEVERITY_ORDER, String(severity).toLowerCase())
      ? String(severity).toLowerCase()
      : 'medium';
    checks.push({
      id: findingId,
      title,
      status: normSev === 'info' ? 'warn' : 'fail',
      severity: normSev,
      detail: evidence,
    });
    findings.push({
      id: findingId,
      agentId: id,
      agentName: name,
      category: overrideCategory,
      severity: normSev,
      title,
      file,
      line,
      evidence,
      recommendation,
    });
  }

  async function runCheck(checkId, title, fn) {
    try {
      await fn();
    } catch (err) {
      finding({
        id: checkId,
        title: `${title} (runtime error)`,
        severity: 'high',
        evidence: err?.stack ? String(err.stack).split('\n').slice(0, 3).join(' | ') : String(err),
        recommendation: 'Investigate uncaught exception thrown during test execution.',
      });
    }
  }

  function finish() {
    const durationMs = Date.now() - startedAt;
    const passed = checks.filter((c) => c.status === 'pass').length;
    const failed = checks.filter((c) => c.status === 'fail').length;
    const warned = checks.filter((c) => c.status === 'warn').length;
    return {
      agentId: id,
      agentName: name,
      category,
      durationMs,
      summary: { total: checks.length, passed, failed, warned },
      checks,
      findings,
    };
  }

  return { pass, finding, runCheck, finish };
}

export function sortFindingsBySeverity(findings) {
  return [...findings].sort((a, b) => {
    const diff = (SEVERITY_ORDER[b.severity] || 0) - (SEVERITY_ORDER[a.severity] || 0);
    if (diff !== 0) return diff;
    return String(a.id).localeCompare(String(b.id));
  });
}

export function formatHarnessMarkdown(report) {
  const lines = [
    '# codey.info Multi-Agent QA & Security Test Harness Report',
    '',
    `- **Run at:** ${report.ranAt}`,
    `- **Target:** \`${report.repoRoot}\` (sandboxed local server: \`${report.sandboxUrl}\`)`,
    `- **Agents executed:** ${report.agents.length}`,
    `- **Checks:** ${report.summary.passed}/${report.summary.totalChecks} passed (${report.summary.failed} failed, ${report.summary.warned} info/warn)`,
    `- **Findings by severity:** Critical: ${report.summary.bySeverity.critical} | High: ${report.summary.bySeverity.high} | Medium: ${report.summary.bySeverity.medium} | Low: ${report.summary.bySeverity.low} | Info: ${report.summary.bySeverity.info}`,
    '',
    '## Agent Scoreboard',
    '',
    '| Agent | Category | Passed | Failed | Info/Warn | Duration |',
    '|---|---|---:|---:|---:|---:|',
  ];

  for (const agent of report.agents) {
    lines.push(
      `| ${agent.agentName} | ${agent.category} | ${agent.summary.passed} | ${agent.summary.failed} | ${agent.summary.warned} | ${agent.durationMs}ms |`
    );
  }

  const sorted = sortFindingsBySeverity(report.findings);
  lines.push('', `## Findings (${sorted.length})`);
  if (sorted.length === 0) {
    lines.push('', 'No defects or security issues found across all testing agents.');
  } else {
    for (const f of sorted) {
      const loc = f.file ? `\`${f.file}${f.line ? `:${f.line}` : ''}\`` : 'runtime/sandbox';
      lines.push(
        '',
        `### [${f.severity.toUpperCase()}] ${f.id} — ${f.title}`,
        `- **Agent:** ${f.agentName} (${f.category})`,
        `- **Location:** ${loc}`,
        f.evidence ? `- **Evidence:** ${f.evidence}` : '',
        f.recommendation ? `- **Recommended fix:** ${f.recommendation}` : ''
      );
    }
  }

  return lines.filter((l) => l !== undefined).join('\n');
}
