import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runPhpBbConversationRound } from '../agents/phpbb-fleet.mjs';
import {
  applyPeerReinforcement,
  computePeerReinforcement,
  crystallizeThreadChronicle,
} from '../tavern/reinforce.mjs';
import { TavernStore } from '../tavern/store.mjs';

test('computePeerReinforcement produces bounded supportive/challenging echoes and suppresses neutral noise', () => {
  const supportive = computePeerReinforcement({
    speakerId: 'aldric',
    targetId: 'big',
    replyBody: 'Spot on, Big — good point about keeping failure logs transparent.',
    relationshipUpdates: [{ targetId: 'big', trustDelta: 0.04, affinityDelta: 0.03 }],
    targetOpinions: [{ topicLabel: 'failure-logs', stance: 'Logs before lore', polarity: 0.6, conviction: 0.5 }],
  });
  assert.equal(supportive.direction, 'reinforced');
  assert.ok(supportive.affectDelta.valenceDelta > 0 && supportive.affectDelta.valenceDelta <= 0.08);
  assert.ok(supportive.relationshipDelta.trustDelta > 0 && supportive.relationshipDelta.trustDelta <= 0.03);
  assert.equal(supportive.opinionAdjustment.conviction, 0.54);

  const challenging = computePeerReinforcement({
    speakerId: 'editor',
    targetId: 'big',
    replyBody: 'I strongly disagree — that argument misses the mark and is overhyped.',
    relationshipUpdates: [{ targetId: 'big', trustDelta: -0.04, affinityDelta: -0.03 }],
    targetOpinions: [{ topicLabel: 'failure-logs', stance: 'Logs before lore', polarity: 0.6, conviction: 0.5 }],
  });
  assert.equal(challenging.direction, 'challenged');
  assert.ok(challenging.affectDelta.valenceDelta < 0);
  assert.ok(challenging.affectDelta.arousalDelta > 0, 'Being challenged energizes arousal');
  assert.equal(challenging.opinionAdjustment.conviction, 0.47);

  const neutral = computePeerReinforcement({
    speakerId: 'mara',
    targetId: 'aldric',
    replyBody: 'Here is a mug of tea for the evening shift.',
    relationshipUpdates: [],
  });
  assert.equal(neutral, null, 'Neutral messages must not create jitter');
});

test('applyPeerReinforcement updates target affect, reciprocal relationship, and opinion conviction with bot-only cap', (t) => {
  const store = new TavernStore(':memory:');
  t.after(() => store.close());

  const { thread, postId } = store.createThread({
    boardSlug: 'taproom',
    authorId: 'big',
    title: 'Failure logs vs tavern lore',
    body: 'We should always inspect raw failure logs before trusting old stories.',
  });
  store.upsertOpinion({
    characterId: 'big',
    topic: 'Failure logs',
    stance: 'Always inspect failure logs first.',
    polarity: 0.6,
    conviction: 0.5,
    sourcePostIds: [postId],
    reason: 'Initial stance',
  });

  const replyPost = store.createPost({
    threadId: thread.id,
    authorId: 'aldric',
    body: 'Spot on, Big — I agree completely on keeping failure logs open.',
  });

  const beforeAffect = store.getCharacterAffect('big');
  const outcome = applyPeerReinforcement({
    store,
    speakerId: 'aldric',
    speakerName: 'Aldric',
    targetId: 'big',
    replyPostId: replyPost.id,
    replyBody: replyPost.body,
    topicTitle: thread.title,
    relationshipUpdates: [{ targetId: 'big', trustDelta: 0.04, affinityDelta: 0.04 }],
  });

  assert.ok(outcome);
  assert.equal(outcome.direction, 'reinforced');
  assert.equal(outcome.opinionTopic, 'failure-logs');
  assert.ok(outcome.opinionConviction > 0.5 && outcome.opinionConviction <= 0.65);

  const afterAffect = store.getCharacterAffect('big');
  assert.ok(afterAffect.valence > beforeAffect.valence);
  const bigChar = store.getCharacter('big');
  const relToAldric = bigChar.relationships.find((r) => r.targetId === 'aldric');
  assert.ok(relToAldric && relToAldric.trust > 0 && relToAldric.affinity > 0);
});

test('crystallizeThreadChronicle gates on depth/voices, indexes into vault_lore_chunks, writes markdown, and refreshes every 4 posts', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-chronicle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = new TavernStore(path.join(dir, 'tavern.db'));
  t.after(() => store.close());
  const chronicleDir = path.join(dir, 'chronicles');

  const shortRes = crystallizeThreadChronicle({
    store,
    topicId: 128,
    title: 'Marine Optics Debate',
    posts: [
      { author: 'Big', body: 'Post 1' },
      { author: 'Editor', body: 'Post 2' },
    ],
    chronicleDir,
  });
  assert.equal(shortRes.crystallized, false);
  assert.equal(shortRes.reason, 'below_min_posts');

  const fourPosts = [
    { author: 'Big', body: 'Check the marine optics failure logs before trusting tavern myths.' },
    { author: 'Editor', body: 'Agreed on logs, though narratives help humans remember why tests mattered.' },
    { author: 'Aldric', body: 'Both belong in the Sunken Archive ledger side by side.' },
    { author: 'Mara', body: 'Fine — bring the raw logs AND the story behind the bar tonight.' },
  ];
  const first = crystallizeThreadChronicle({
    store,
    topicId: 128,
    title: 'Marine Optics Debate',
    posts: fourPosts,
    chronicleDir,
  });
  assert.equal(first.crystallized, true);
  assert.equal(first.postCount, 4);
  assert.equal(first.participantCount, 4);
  assert.ok(first.filePath && fs.existsSync(first.filePath));

  // Immediately recallable via store.searchVaultLore!
  const recalled = store.searchVaultLore({ queryText: 'marine optics failure logs', limit: 3 });
  assert.ok(recalled.some((c) => c.docId === 'chronicle:phpbb:128'));

  // Calling again at 5 posts skips refresh until +4 new posts arrive (post 8)
  const freshSkip = crystallizeThreadChronicle({
    store,
    topicId: 128,
    title: 'Marine Optics Debate',
    posts: [...fourPosts, { author: 'Nix', body: 'Post 5 checking in.' }],
    chronicleDir,
  });
  assert.equal(freshSkip.crystallized, false);
  assert.equal(freshSkip.reason, 'already_fresh');

  // At 8 posts it refreshes cleanly
  const refreshed = crystallizeThreadChronicle({
    store,
    topicId: 128,
    title: 'Marine Optics Debate',
    posts: [
      ...fourPosts,
      { author: 'Nix', body: 'Post 5.' },
      { author: 'Percy', body: 'Post 6.' },
      { author: 'Codey', body: 'Post 7.' },
      { author: 'Eve', body: 'Post 8 synthesis.' },
    ],
    chronicleDir,
  });
  assert.equal(refreshed.crystallized, true);
  assert.equal(refreshed.postCount, 8);
});

test('End-to-end phpBB round triggers peer reinforcement and auto-crystallizes active multi-voice threads', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tavern-phpbb-reinforce-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const topics = new Map([
    [
      128,
      {
        id: 128,
        title: 'Should the Sunken Archive stay sealed?',
        posts: [
          { id: 1, author: 'Mara', body: 'The Iron Key stays behind my bar until everyone earns trust.' },
          { id: 2, author: 'Aldric', body: 'Secrecy breeds superstition, Mara — open the Sunken Archive.' },
          { id: 3, author: 'Big', body: 'Log every inspection before anyone turns a single key.' },
        ],
      },
    ],
  ]);
  let nextPostId = 10;

  const makeClient = () => {
    let user = null;
    return {
      clearCookies() {},
      async login({ username }) { user = username; return { ok: true }; },
      async register({ username }) { user = username; return { ok: true }; },
      async joinGroup() { return { ok: true }; },
      async listPublicBoards() { return [{ id: 5, name: 'AI' }]; },
      async listTopics() { return [{ id: 128, title: topics.get(128).title }]; },
      async readTopic() { const tp = topics.get(128); return { id: tp.id, title: tp.title, posts: [...tp.posts] }; },
      async replyToTopic({ message }) {
        const id = nextPostId++;
        topics.get(128).posts.push({ id, author: user, body: message });
        return { ok: true, postId: id, pendingApproval: false };
      },
    };
  };

  const reinforcingLlm = {
    info: { provider: 'test', model: 'reinforce-sim', isMock: false },
    async generateTurn(input) {
      const lastId = input.posts[input.posts.length - 1].id;
      return {
        reply: 'Spot on, Big — good point about logging every inspection before touching the Sunken Archive.',
        mood: 'engaged',
        emotionShift: { valenceDelta: 0.08, arousalDelta: 0.05, dominanceDelta: 0.02, emotion: 'warm', trigger: 'Endorsed Big' },
        opinionUpdate: null,
        memory: { kind: 'observation', text: 'Backed Big on logging inspections.', confidence: 0.7, sourcePostIds: [lastId], supersedesMemoryId: null },
        traitDeltas: {},
        traitReason: '',
        relationshipUpdates: [{ targetId: 'big', trustDelta: 0.04, affinityDelta: 0.04, note: 'Solid practical standard' }],
      };
    },
  };

  const dbPath = path.join(dir, 'tavern.db');
  const res = await runPhpBbConversationRound({
    statePath: path.join(dir, 'agents.json'),
    dbPath,
    fandomStatePath: path.join(dir, 'fandoms.json'),
    mode: 'reply',
    topicId: 128,
    agentIds: ['nix'],
    maxSpeakers: 1,
    enableNews: false,
    readAllPublicBoards: false,
    speakerDelayMs: 0,
    llm: reinforcingLlm,
    clientFactory: makeClient,
  });

  assert.equal(res.status, 'completed');
  assert.equal(res.actions.length, 1);
  assert.equal(res.actions[0].peerReinforcement?.targetId, 'big');
  assert.equal(res.actions[0].peerReinforcement?.direction, 'reinforced');
  assert.equal(res.actions[0].chronicleCrystallized, true);

  const verifyStore = new TavernStore(dbPath);
  t.after(() => verifyStore.close());
  const loreHits = verifyStore.searchVaultLore({ queryText: 'Sunken Archive Iron Key', limit: 3 });
  assert.ok(loreHits.some((c) => c.docId === 'chronicle:phpbb:128'));
  assert.ok(fs.existsSync(path.join(dir, 'chronicles', 'chronicle_phpbb_128.md')));
});
