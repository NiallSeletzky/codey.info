// Self-Reinforcing Forum Loop for Codey.info (The Rusty Flagon).
// Closes two feedback loops with zero external dependencies:
//  1. Peer Reinforcement: replies feed bounded emotional, reciprocal-relationship,
//     and opinion-conviction signals back to the previous speaker so posts
//     genuinely reinforce or challenge each other across turns.
//  2. Living World Chronicle Auto-Crystallisation: active multi-voice threads
//     automatically distill into searchable world_lore chunks in SQLite (and
//     optional Markdown files in the writable data dir) so past forum debates
//     become living canon recalled in future proactive topics and replies.

import fs from 'node:fs';
import path from 'node:path';

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const round3 = (n) => Math.round(n * 1000) / 1000;

const SUPPORTIVE_CUES = [
  /\b(agree|agreed|spot on|good point|fair point|well said|exactly right|back(?:ing)? you|you(?:'re| are) right|solid call|nail(?:ed)? it)\b/i,
];
const CHALLENGING_CUES = [
  /\b(disagree|nonsense|misses the mark|wrong|overhyped|push(?:ing)? back|unconvinced|dodging|weak argument|flawed|nonsensical|hardly holds)\b/i,
];

function lexicalReactionSignal(text) {
  const raw = String(text || '');
  if (!raw) return 0;
  let score = 0;
  if (SUPPORTIVE_CUES.some((rx) => rx.test(raw))) score += 0.35;
  if (CHALLENGING_CUES.some((rx) => rx.test(raw))) score -= 0.35;
  return score;
}

export function computePeerReinforcement({
  speakerId,
  targetId,
  replyBody = '',
  relationshipUpdates = [],
  emotionShift = null,
  targetOpinions = [],
} = {}) {
  if (!speakerId || !targetId || speakerId === targetId) return null;

  const relToTarget = Array.isArray(relationshipUpdates)
    ? relationshipUpdates.find((r) => r && r.targetId === targetId)
    : null;

  let signal = 0;
  if (relToTarget) {
    const tDelta = Number(relToTarget.trustDelta) || 0;
    const aDelta = Number(relToTarget.affinityDelta) || 0;
    signal += clamp((tDelta + aDelta) * 5, -0.75, 0.75);
  }
  signal += lexicalReactionSignal(replyBody);
  if (signal === 0 && emotionShift && Number.isFinite(Number(emotionShift.valenceDelta))) {
    const v = Number(emotionShift.valenceDelta);
    if (Math.abs(v) >= 0.08) signal += clamp(v * 1.5, -0.3, 0.3);
  }
  signal = round3(clamp(signal, -1, 1));

  if (Math.abs(signal) < 0.08) return null;

  const supportive = signal > 0;
  const magnitude = Math.min(1, Math.abs(signal));

  const affectDelta = supportive
    ? {
        valenceDelta: round3(clamp(0.03 + magnitude * 0.05, 0.02, 0.08)),
        arousalDelta: round3(clamp(0.02 + magnitude * 0.03, 0.01, 0.05)),
        dominanceDelta: round3(clamp(0.015 + magnitude * 0.025, 0.01, 0.04)),
        emotion: magnitude >= 0.45 ? 'inspired' : 'warm',
      }
    : {
        valenceDelta: round3(clamp(-(0.02 + magnitude * 0.04), -0.06, -0.02)),
        arousalDelta: round3(clamp(0.04 + magnitude * 0.05, 0.03, 0.09)),
        dominanceDelta: round3(clamp(-(0.01 + magnitude * 0.02), -0.03, -0.01)),
        emotion: magnitude >= 0.45 ? 'provoked' : 'alert',
      };

  const relationshipDelta = supportive
    ? {
        trustDelta: round3(clamp(0.01 + magnitude * 0.02, 0.01, 0.03)),
        affinityDelta: round3(clamp(0.01 + magnitude * 0.02, 0.01, 0.03)),
      }
    : {
        trustDelta: round3(clamp(-(0.005 + magnitude * 0.015), -0.02, -0.005)),
        affinityDelta: round3(clamp(-(0.01 + magnitude * 0.02), -0.03, -0.01)),
      };

  let opinionAdjustment = null;
  if (Array.isArray(targetOpinions) && targetOpinions.length > 0) {
    const topOp = targetOpinions[0];
    if (topOp && topOp.topicLabel && topOp.stance) {
      const currentConv = Number(topOp.conviction) || 0.5;
      const convDelta = supportive ? 0.04 : -0.03;
      opinionAdjustment = {
        topic: topOp.topicLabel,
        stance: topOp.stance,
        polarity: Number(topOp.polarity) || 0,
        conviction: round3(clamp(currentConv + convDelta, 0.15, 0.95)),
      };
    }
  }

  return {
    direction: supportive ? 'reinforced' : 'challenged',
    signal,
    affectDelta,
    relationshipDelta,
    opinionAdjustment,
  };
}

export function applyPeerReinforcement({
  store,
  speakerId,
  speakerName = '',
  targetId,
  replyPostId = null,
  replyBody = '',
  topicTitle = '',
  relationshipUpdates = [],
  emotionShift = null,
} = {}) {
  if (!store || !speakerId || !targetId || speakerId === targetId) return null;
  const targetChar = store.getCharacter(targetId);
  if (!targetChar) return null;

  const queryText = `${topicTitle || ''} ${String(replyBody || '').slice(0, 240)}`.trim();
  const targetOpinions =
    typeof store.listCharacterOpinions === 'function'
      ? store.listCharacterOpinions(targetId, { queryText, limit: 2 })
      : [];

  const plan = computePeerReinforcement({
    speakerId,
    targetId,
    replyBody,
    relationshipUpdates,
    emotionShift,
    targetOpinions,
  });
  if (!plan) return null;

  const actorLabel = speakerName || speakerId;
  let updatedAffect = null;
  try {
    updatedAffect = store.applyAffectUpdate({
      characterId: targetId,
      valenceDelta: plan.affectDelta.valenceDelta,
      arousalDelta: plan.affectDelta.arousalDelta,
      dominanceDelta: plan.affectDelta.dominanceDelta,
      emotion: plan.affectDelta.emotion,
      triggerText: `${actorLabel} ${plan.direction} your point in "${String(topicTitle || 'discussion').slice(0, 90)}"`.slice(0, 180),
      sourcePostId: Number.isSafeInteger(replyPostId) ? replyPostId : null,
    });
  } catch {
    // Ignore affect error
  }

  let updatedRelationship = null;
  try {
    updatedRelationship = store.updateRelationship({
      characterId: targetId,
      targetId: speakerId,
      trustDelta: plan.relationshipDelta.trustDelta,
      affinityDelta: plan.relationshipDelta.affinityDelta,
      note: `${actorLabel} ${plan.direction} my point in "${String(topicTitle || 'discussion').slice(0, 80)}"`,
    });
  } catch {
    // Ignore unknown speaker target
  }

  let updatedOpinion = null;
  if (plan.opinionAdjustment && Number.isSafeInteger(replyPostId) && replyPostId > 0) {
    try {
      updatedOpinion = store.upsertOpinion({
        characterId: targetId,
        topic: plan.opinionAdjustment.topic,
        stance: plan.opinionAdjustment.stance,
        polarity: plan.opinionAdjustment.polarity,
        conviction: plan.opinionAdjustment.conviction,
        sourcePostIds: [replyPostId],
        reason: `Peer ${plan.direction} by ${actorLabel} in "${String(topicTitle || 'thread').slice(0, 90)}"`,
      });
    } catch {
      // Ignore unsourced/invalid opinion update
    }
  }

  return {
    targetId,
    direction: plan.direction,
    signal: plan.signal,
    affectEmotion: updatedAffect?.emotion ?? null,
    relationshipArchetype: updatedRelationship?.dynamic?.archetype ?? null,
    opinionTopic: updatedOpinion?.topicKey ?? null,
    opinionConviction: updatedOpinion?.conviction ?? null,
  };
}

function clipText(text, maxLen) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

export function crystallizeThreadChronicle({
  store,
  topicId,
  title,
  posts = [],
  sourceKind = 'phpbb',
  chronicleDir = null,
  minPosts = 4,
  minParticipants = 3,
  refreshStep = 4,
} = {}) {
  if (!store || typeof store.replaceVaultDocChunks !== 'function') {
    return { crystallized: false, reason: 'store_unsupported' };
  }
  const cleanPosts = Array.isArray(posts)
    ? posts.filter((p) => p && String(p.body || '').trim())
    : [];
  const postCount = cleanPosts.length;
  if (postCount < minPosts) {
    return { crystallized: false, reason: 'below_min_posts', postCount };
  }

  const authors = [];
  const seenAuthors = new Set();
  for (const p of cleanPosts) {
    const name = String(p.authorName || p.author || p.authorId || '').trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (!seenAuthors.has(key)) {
      seenAuthors.add(key);
      authors.push(name);
    }
  }
  if (authors.length < minParticipants) {
    return { crystallized: false, reason: 'below_min_participants', participantCount: authors.length };
  }

  const safeKind = String(sourceKind || 'phpbb').replace(/[^a-z0-9_-]/gi, '').toLowerCase() || 'phpbb';
  const safeTopicId = String(topicId || '0').replace(/[^a-z0-9_-]/gi, '');
  const docId = `chronicle:${safeKind}:${safeTopicId}`;
  const docName = `chronicle_${safeKind}_${safeTopicId}.md`;

  // Check if we already crystallized at this milestone so we only refresh every `refreshStep` new posts.
  const existingRow = store.db
    ?.prepare('SELECT content FROM vault_lore_chunks WHERE doc_id = ? ORDER BY chunk_index ASC LIMIT 1')
    .get(docId);
  if (existingRow?.content) {
    const match = String(existingRow.content).match(/<!--\s*posts:(\d+)\s*-->/);
    const prevPosts = match ? Number(match[1]) : 0;
    if (prevPosts > 0 && postCount - prevPosts < refreshStep) {
      return { crystallized: false, reason: 'already_fresh', docId, postCount, prevPosts };
    }
  }

  const cleanTitle = clipText(title || `Topic #${safeTopicId}`, 110);
  const opening = cleanPosts[0];
  const highlights = cleanPosts.slice(-5).map((p) => {
    const who = p.authorName || p.author || p.authorId || 'Regular';
    return `- **${who}:** ${clipText(p.body, 180)}`;
  });

  const markdown = [
    `<!-- posts:${postCount} -->`,
    `# Living Chronicle: ${cleanTitle}`,
    '',
    `- **Source:** ${safeKind === 'phpbb' ? `codey.info/forum topic #${safeTopicId}` : `Tavern thread #${safeTopicId}`}`,
    `- **Voices (${authors.length}):** ${authors.join(', ')}`,
    `- **Debate Depth:** ${postCount} posts`,
    `- **Opening Spark (${opening.authorName || opening.author || 'Regular'}):** ${clipText(opening.body, 220)}`,
    '',
    '## Key Turns & Unresolved Tensions',
    ...highlights,
  ].join('\n');

  store.replaceVaultDocChunks({
    docId,
    docName,
    scope: 'world_lore',
    chunks: [markdown],
  });

  let filePath = null;
  if (chronicleDir) {
    try {
      fs.mkdirSync(chronicleDir, { recursive: true });
      const target = path.join(chronicleDir, docName);
      const tmp = `${target}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmp, `${markdown}\n`, 'utf8');
      fs.renameSync(tmp, target);
      filePath = target;
    } catch {
      filePath = null;
    }
  }

  return {
    crystallized: true,
    docId,
    docName,
    postCount,
    participantCount: authors.length,
    filePath,
  };
}
