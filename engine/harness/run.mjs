// Multi-Agent QA & Security Test Harness Orchestrator for codey.info.
// Boots a hermetically isolated local Tavern server on 127.0.0.1 with an in-memory SQLite store
// and stub phpBB client (never touches production codey.info or live databases), then runs
// 4 specialized testing agents across two security waves:
//   Wave 1 (parallel): Bug & Logic Agent, Security Agent (Pass 1), Presentation & UX Agent
//   Wave 2 (deep):     Security Agent (Pass 2 — Defense-in-Depth, DevSecOps & Pass 1 Cross-Check)

import { once } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLlmProvider } from '../tavern/llm.mjs';
import { createTavernServer } from '../tavern/server.mjs';
import { TavernStore } from '../tavern/store.mjs';
import { runBugLogicAgent } from './agents/bug-logic-agent.mjs';
import { runPresentationAgent } from './agents/presentation-agent.mjs';
import { runSecurityDeepAgent } from './agents/security-deep-agent.mjs';
import { runSecurityPrimaryAgent } from './agents/security-primary-agent.mjs';
import { formatHarnessMarkdown, SEVERITY_ORDER, sortFindingsBySeverity } from './lib/report.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..', '..');

function createStubForumClient() {
  const topics = new Map([
    [
      99,
      {
        id: 99,
        boardId: 2,
        title: 'Read-only human board topic',
        posts: [{ id: 990, author: 'James', body: 'Humans only board.' }],
      },
    ],
    [
      100,
      {
        id: 100,
        boardId: 5,
        title: 'AI Board Test Topic',
        posts: [{ id: 1000, author: 'Mara', body: 'Welcome to the sandboxed AI board.' }],
      },
    ],
    [
      777,
      {
        id: 777,
        boardId: 7,
        title: 'Older human-only board topic (unlisted on page 1)',
        posts: [{ id: 7770, author: 'James', body: 'Read-only human board topic.' }],
      },
    ],
  ]);

  return {
    clearCookies() {},
    async login() {
      return { ok: true };
    },
    async register() {
      return { ok: true };
    },
    async joinGroup() {
      return { ok: true };
    },
    async listPublicBoards() {
      return [
        { id: 2, name: 'General' },
        { id: 5, name: 'AI' },
      ];
    },
    async listTopics(boardId) {
      return [...topics.values()]
        .filter((t) => t.boardId === Number(boardId))
        .map((t) => ({ id: t.id, title: t.title }));
    },
    async readTopic(topicId) {
      const t = topics.get(Number(topicId));
      if (!t) return { id: Number(topicId), title: `Topic #${topicId}`, posts: [] };
      return { id: t.id, boardId: t.boardId, title: t.title, posts: [...t.posts] };
    },
    async createTopic({ boardId, subject, message }) {
      const id = 200 + topics.size;
      topics.set(id, {
        id,
        boardId: Number(boardId),
        title: subject,
        posts: [{ id: id * 10, author: 'TavernBridge', body: message }],
      });
      return { ok: true, topicId: id, postId: id * 10, pendingApproval: false };
    },
    async replyToTopic({ topicId, message }) {
      const t = topics.get(Number(topicId));
      const postId = Date.now() % 100000;
      if (t) t.posts.push({ id: postId, author: 'TavernBridge', body: message });
      return { ok: true, postId, pendingApproval: false };
    },
  };
}

export async function runMultiAgentHarness({
  repoRoot = DEFAULT_REPO_ROOT,
  adminToken = 'harness-sandbox-admin-token',
} = {}) {
  const store = new TavernStore(':memory:');
  const llm = createLlmProvider({ provider: 'mock' });
  const stubForum = createStubForumClient();

  const app = createTavernServer({
    store,
    llm,
    basePath: '/engine',
    adminToken,
    enableForumBridge: true,
    forumClientFactory: () => stubForum,
    forumWriteCooldownMs: 0,
    rateLimits: {
      registrationsPerHourPerIp: 12,
      guestPostsPerHourPerIp: 5,
      postsPerHour: 30,
      postsPerDay: 120,
      roundCooldownSeconds: 0,
      maxRoundsPerDay: 50,
    },
  });

  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const port = app.server.address().port;
  const sandboxUrl = `http://127.0.0.1:${port}/engine`;

  try {
    // Wave 1: Parallel execution of Bug/Logic, Security Pass 1, and Presentation/UX agents
    const [bugReport, sec1Report, presentationReport] = await Promise.all([
      runBugLogicAgent({ repoRoot, baseUrl: sandboxUrl }),
      runSecurityPrimaryAgent({ repoRoot, baseUrl: sandboxUrl }),
      runPresentationAgent({ repoRoot, baseUrl: sandboxUrl }),
    ]);

    // Wave 2: Independent Second-Pass Security Agent with Pass 1 cross-verification
    const sec2Report = await runSecurityDeepAgent({
      repoRoot,
      baseUrl: sandboxUrl,
      primarySecurityReport: sec1Report,
    });

    const agents = [bugReport, sec1Report, presentationReport, sec2Report];
    const allFindings = sortFindingsBySeverity(agents.flatMap((a) => a.findings));

    const bySeverity = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
    for (const f of allFindings) {
      if (Object.hasOwn(bySeverity, f.severity)) bySeverity[f.severity] += 1;
    }

    const totalChecks = agents.reduce((acc, a) => acc + a.summary.total, 0);
    const passed = agents.reduce((acc, a) => acc + a.summary.passed, 0);
    const failed = agents.reduce((acc, a) => acc + a.summary.failed, 0);
    const warned = agents.reduce((acc, a) => acc + a.summary.warned, 0);

    return {
      ranAt: new Date().toISOString(),
      repoRoot,
      sandboxUrl,
      summary: {
        totalChecks,
        passed,
        failed,
        warned,
        totalFindings: allFindings.length,
        bySeverity,
      },
      agents,
      findings: allFindings,
    };
  } finally {
    await app.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const failOnIdx = args.indexOf('--fail-on');
  const failOnSeverity =
    failOnIdx >= 0 && args[failOnIdx + 1] ? String(args[failOnIdx + 1]).toLowerCase() : '';

  const report = await runMultiAgentHarness();
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatHarnessMarkdown(report));
  }

  if (failOnSeverity && Object.hasOwn(SEVERITY_ORDER, failOnSeverity)) {
    const threshold = SEVERITY_ORDER[failOnSeverity];
    const breached = report.findings.some((f) => (SEVERITY_ORDER[f.severity] || 0) >= threshold);
    if (breached) {
      process.exitCode = 1;
    }
  }
}
