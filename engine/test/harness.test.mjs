import assert from 'node:assert/strict';
import test from 'node:test';
import { formatHarnessMarkdown } from '../harness/lib/report.mjs';
import { runMultiAgentHarness } from '../harness/run.mjs';

test('Multi-agent QA & security test harness runs all 4 agents hermetically against sandboxed local Tavern', async () => {
  const report = await runMultiAgentHarness();

  assert.equal(report.agents.length, 4);
  assert.deepEqual(
    report.agents.map((a) => a.agentId),
    [
      'bug-logic-agent',
      'security-primary-agent',
      'presentation-agent',
      'security-deep-agent',
    ]
  );

  // Confirm sandbox ran strictly on loopback
  assert.match(report.sandboxUrl, /^http:\/\/127\.0\.0\.1:\d+\/engine$/);

  // Confirm every agent executed multiple real checks without throwing uncaught harness errors
  for (const agent of report.agents) {
    assert.ok(agent.summary.total >= 5, `${agent.agentId} should execute >= 5 checks`);
    for (const f of agent.findings) {
      assert.doesNotMatch(
        f.title,
        /\(runtime error\)$/,
        `${agent.agentId} check ${f.id} threw an uncaught runtime error: ${f.evidence}`
      );
    }
  }

  // Confirm Markdown formatter renders scoreboard and findings cleanly
  const md = formatHarnessMarkdown(report);
  assert.match(md, /codey\.info Multi-Agent QA & Security Test Harness Report/);
  assert.match(md, /Agent Scoreboard/);
  assert.match(md, /Security Agent \(Pass 1/);
  assert.match(md, /Security Agent \(Pass 2/);
});
