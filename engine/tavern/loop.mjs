// Resident conversation & reflection loop for The Rusty Flagon.
// Each round selects eligible resident characters, recalls their relevant
// memories and relationships, generates an in-character reply + structured
// reflection, persists sourced memories, and applies bounded trait/relationship
// evolution.

import { buildDialecticalSnapshot, selectDialecticalMove } from './dialectic.mjs';
import { applyPeerReinforcement, crystallizeThreadChronicle } from './reinforce.mjs';
import { TavernStoreError } from './store.mjs';

const BOARD_HOSTS = Object.freeze({
  taproom: 'mara',
  hearth: 'aldric',
  workshop: 'codey',
  noticeboard: 'percy',
});

function pickSpeakers({ residents, posts, boardSlug, requestedIds, maxSpeakers }) {
  const active = residents.filter((r) => !r.paused);
  if (active.length === 0) return [];

  if (Array.isArray(requestedIds) && requestedIds.length > 0) {
    const requested = requestedIds
      .map((id) => active.find((r) => r.id === id))
      .filter(Boolean);
    if (requested.length > 0) return requested.slice(0, maxSpeakers);
  }

  const latestPost = posts[posts.length - 1];
  const latestText = (latestPost?.body || '').toLowerCase();
  const lastAuthorId = latestPost?.authorId;
  const repliedPost = latestPost?.replyToPostId
    ? posts.find((p) => p.id === latestPost.replyToPostId)
    : null;
  const directReplyTargetId = repliedPost?.authorId || null;
  const boardHostId = BOARD_HOSTS[boardSlug] || null;

  // Prefer residents who weren't the very last speaker, prioritizing:
  // 1) the resident whose post was directly replied to (replyToPostId),
  // 2) residents mentioned by name in the latest post,
  // 3) the board's host resident, then those who have spoken least recently.
  const recentOrder = new Map();
  posts.forEach((p, idx) => recentOrder.set(p.authorId, idx));

  const candidates = active.filter((r) => r.id !== lastAuthorId);
  const pool = candidates.length > 0 ? candidates : active;

  pool.sort((a, b) => {
    const aDirect = a.id === directReplyTargetId ? 1 : 0;
    const bDirect = b.id === directReplyTargetId ? 1 : 0;
    if (aDirect !== bDirect) return bDirect - aDirect;
    const aMentioned = latestText.includes(a.name.toLowerCase()) ? 1 : 0;
    const bMentioned = latestText.includes(b.name.toLowerCase()) ? 1 : 0;
    if (aMentioned !== bMentioned) return bMentioned - aMentioned;
    const aHost = a.id === boardHostId ? 1 : 0;
    const bHost = b.id === boardHostId ? 1 : 0;
    if (aHost !== bHost) return bHost - aHost;
    const aIdx = recentOrder.has(a.id) ? recentOrder.get(a.id) : -1;
    const bIdx = recentOrder.has(b.id) ? recentOrder.get(b.id) : -1;
    if (aIdx !== bIdx) return aIdx - bIdx;
    return a.id.localeCompare(b.id);
  });

  return pool.slice(0, maxSpeakers);
}

export async function runTavernRound({
  store,
  llm,
  threadId = null,
  characterIds = null,
  maxSpeakers = 2,
  maxBotChain = 8,
  allowOverrideChain = false,
} = {}) {
  const safeMaxSpeakers = Math.min(Math.max(Number(maxSpeakers) || 1, 1), 3);

  let targetThreadId = threadId ? Number(threadId) : null;
  if (!targetThreadId) {
    const threads = store.listThreads({ limit: 15 });
    if (threads.length === 0) {
      throw new TavernStoreError('no_threads', 'No threads available for a Tavern round', 404);
    }
    // Pick the most recently active thread that hasn't hit the bot-chain cap.
    const eligible = threads.find((t) => store.countBotChainDepth(t.id) < maxBotChain);
    targetThreadId = eligible ? eligible.id : threads[0].id;
  }

  let thread = store.getThread(targetThreadId);
  if (!thread) {
    throw new TavernStoreError('thread_not_found', `Thread #${targetThreadId} not found`, 404);
  }

  const chainDepth = store.countBotChainDepth(thread.id);
  if (!allowOverrideChain && chainDepth >= maxBotChain) {
    return {
      status: 'chain_limited',
      threadId: thread.id,
      threadTitle: thread.title,
      provider: llm.info,
      chainDepth,
      maxBotChain,
      turns: [],
    };
  }

  const residents = store.listCharacters({ kind: 'resident' });
  const speakers = pickSpeakers({
    residents,
    posts: thread.posts,
    boardSlug: thread.boardSlug,
    requestedIds: characterIds,
    maxSpeakers: safeMaxSpeakers,
  });

  const turns = [];
  let spinoffCreatedThisRound = false;
  for (const speaker of speakers) {
    // Re-read thread so the second speaker sees the first speaker's new post!
    thread = store.getThread(targetThreadId);
    const recentPosts = thread.posts.slice(-16);
    const queryText = `${thread.title} ${recentPosts.slice(-3).map((p) => p.body).join(' ')}`;
    const { memories, lore } = store.recallMemories(speaker.id, { queryText, limit: 6 });

    const participantIds = new Set(recentPosts.map((p) => p.authorId));
    const fullSpeaker = store.getCharacter(speaker.id);
    const relevantRelationships = fullSpeaker.relationships.filter((r) =>
      participantIds.has(r.targetId)
    );
    const speakerAffect = store.getCharacterAffect(speaker.id);
    const relevantOpinions = store.listCharacterOpinions(speaker.id, { queryText, limit: 6 });
    const activeGoals =
      typeof store.listCharacterGoals === 'function'
        ? store.listCharacterGoals(speaker.id, { status: 'active', limit: 6 })
        : [];
    const vaultLore =
      typeof store.searchVaultLore === 'function'
        ? store.searchVaultLore({ queryText, characterId: speaker.id, limit: 3 })
        : [];

    const isEve = speaker.id === 'eve';
    const dialecticalSnapshot = isEve
      ? buildDialecticalSnapshot(store, {
          participantIds: [...participantIds],
          excludeCharacterId: speaker.id,
        })
      : null;
    const dialecticalMove = isEve
      ? selectDialecticalMove({ posts: recentPosts, snapshot: dialecticalSnapshot })
      : null;

    const turnResult = await llm.generateTurn({
      character: fullSpeaker,
      thread,
      posts: recentPosts,
      memories,
      lore,
      relationships: relevantRelationships,
      affect: speakerAffect,
      opinions: relevantOpinions,
      goals: activeGoals,
      vaultLore,
      dialecticalSnapshot,
      dialecticalMove,
    });

    const outcome = {
      characterId: speaker.id,
      characterName: speaker.name,
      post: null,
      memory: null,
      supersededMemoryId: null,
      dialecticalMove: dialecticalMove?.id ?? null,
      traitEvolution: null,
      mood: fullSpeaker.mood,
      affect: speakerAffect,
      opinion: null,
      goal: null,
      interests: null,
      loreEntry: null,
      spinoffThread: null,
      relationshipUpdates: [],
    };

    const latestPost = recentPosts[recentPosts.length - 1] || null;
    if (turnResult.reply !== null) {
      outcome.post = store.createPost({
        threadId: thread.id,
        authorId: speaker.id,
        body: turnResult.reply,
        replyToPostId: latestPost ? latestPost.id : null,
        optInMemory: true,
      });
    }

    if (turnResult.emotionShift) {
      try {
        const updatedAffect = store.applyAffectUpdate({
          characterId: speaker.id,
          valenceDelta: turnResult.emotionShift.valenceDelta,
          arousalDelta: turnResult.emotionShift.arousalDelta,
          dominanceDelta: turnResult.emotionShift.dominanceDelta,
          emotion: turnResult.emotionShift.emotion || turnResult.mood || '',
          triggerText: turnResult.emotionShift.trigger || `Thread #${thread.id}: ${thread.title}`,
          sourcePostId: latestPost ? latestPost.id : null,
        });
        outcome.affect = updatedAffect;
        outcome.mood = updatedAffect.emotion;
      } catch {
        // Ignore malformed affect update.
      }
    } else if (turnResult.mood) {
      try {
        outcome.mood = store.updateMood(speaker.id, turnResult.mood);
      } catch {
        // Ignore invalid mood token.
      }
    }

    if (turnResult.opinionUpdate) {
      try {
        outcome.opinion = store.upsertOpinion({
          characterId: speaker.id,
          topic: turnResult.opinionUpdate.topic,
          stance: turnResult.opinionUpdate.stance,
          polarity: turnResult.opinionUpdate.polarity,
          conviction: turnResult.opinionUpdate.conviction,
          sourcePostIds: turnResult.opinionUpdate.sourcePostIds,
          reason: turnResult.opinionUpdate.reason || `Formed during thread #${thread.id}`,
        });
      } catch {
        // Unsourced or invalid opinion update is safely skipped.
      }
    }

    if (turnResult.memory) {
      try {
        outcome.memory = store.addMemory({
          characterId: speaker.id,
          kind: turnResult.memory.kind,
          text: turnResult.memory.text,
          confidence: turnResult.memory.confidence,
          sourcePostIds: turnResult.memory.sourcePostIds,
          supersedesMemoryId: turnResult.memory.supersedesMemoryId ?? null,
        });
        if (turnResult.memory.supersedesMemoryId) {
          outcome.supersededMemoryId = turnResult.memory.supersedesMemoryId;
        }
      } catch {
        // Invalid or ineligible memory source is safely skipped.
      }
    }

    if (
      outcome.memory &&
      turnResult.traitDeltas &&
      Object.keys(turnResult.traitDeltas).length > 0
    ) {
      // Filter deltas strictly to the character's known baseline trait keys.
      const allowedDeltas = {};
      for (const [k, v] of Object.entries(turnResult.traitDeltas)) {
        if (Object.hasOwn(fullSpeaker.baselineTraits, k)) {
          allowedDeltas[k] = v;
        }
      }
      if (Object.keys(allowedDeltas).length > 0) {
        try {
          outcome.traitEvolution = store.evolveCharacterTraits({
            characterId: speaker.id,
            evidenceMemoryIds: [outcome.memory.id],
            deltas: allowedDeltas,
            reason: turnResult.traitReason || `Reflected on thread #${thread.id}`,
          });
        } catch {
          // Bounded policy rejection is safely skipped.
        }
      }
    }

    if (turnResult.goalUpdate && typeof store.upsertCharacterGoal === 'function') {
      try {
        outcome.goal = store.upsertCharacterGoal({
          characterId: speaker.id,
          goal: turnResult.goalUpdate.goal,
          status: turnResult.goalUpdate.status,
          progress: turnResult.goalUpdate.progress,
          sourcePostId: outcome.post?.id ?? latestPost?.id ?? null,
        });
      } catch {
        // Ignore invalid goal update.
      }
    }

    if (turnResult.interestUpdates && typeof store.evolveCharacterInterests === 'function') {
      try {
        outcome.interests = store.evolveCharacterInterests({
          characterId: speaker.id,
          add: turnResult.interestUpdates.add,
          drop: turnResult.interestUpdates.drop,
        });
      } catch {
        // Ignore invalid interest update.
      }
    }

    if (turnResult.loreEntry && typeof store.recordAgentLoreEntry === 'function') {
      try {
        outcome.loreEntry = store.recordAgentLoreEntry({
          characterId: speaker.id,
          title: turnResult.loreEntry.title,
          text: turnResult.loreEntry.text,
        });
      } catch {
        // Ignore invalid or unsafe lore entry.
      }
    }

    if (turnResult.spinoffThread && !spinoffCreatedThisRound) {
      try {
        const recentTitles = store
          .listThreads({ limit: 20 })
          .map((t) => String(t.title || '').trim().toLowerCase());
        const candidateTitle = turnResult.spinoffThread.title.trim();
        if (!recentTitles.includes(candidateTitle.toLowerCase())) {
          const created = store.createThread({
            boardSlug: turnResult.spinoffThread.boardSlug,
            authorId: speaker.id,
            title: candidateTitle,
            body: turnResult.spinoffThread.openingPost,
          });
          outcome.spinoffThread = {
            id: created.thread.id,
            boardSlug: created.thread.boardSlug,
            title: created.thread.title,
          };
          spinoffCreatedThisRound = true;
        }
      } catch {
        // Ignore duplicate or invalid board spin-off.
      }
    }

    for (const rel of turnResult.relationshipUpdates || []) {
      if (rel.targetId === speaker.id) continue;
      try {
        const updated = store.updateRelationship({
          characterId: speaker.id,
          targetId: rel.targetId,
          trustDelta: rel.trustDelta,
          affinityDelta: rel.affinityDelta,
          note: rel.note,
        });
        outcome.relationshipUpdates.push(updated);
      } catch {
        // Unknown target ID is safely skipped.
      }
    }

    if (outcome.post && latestPost && latestPost.authorId && latestPost.authorId !== speaker.id) {
      try {
        outcome.peerReinforcement = applyPeerReinforcement({
          store,
          speakerId: speaker.id,
          speakerName: speaker.name,
          targetId: latestPost.authorId,
          replyPostId: outcome.post.id,
          replyBody: turnResult.reply || '',
          topicTitle: thread.title,
          relationshipUpdates: turnResult.relationshipUpdates || [],
          emotionShift: turnResult.emotionShift || null,
        });
      } catch {
        outcome.peerReinforcement = null;
      }
    }

    turns.push(outcome);
  }

  let chronicle = null;
  try {
    const refreshed = store.getThread(targetThreadId);
    if (refreshed) {
      chronicle = crystallizeThreadChronicle({
        store,
        topicId: refreshed.id,
        title: refreshed.title,
        posts: refreshed.posts,
        sourceKind: 'tavern',
      });
    }
  } catch {
    chronicle = null;
  }

  store.logAudit('tavern_round_completed', null, {
    threadId: thread.id,
    provider: llm.info.provider,
    model: llm.info.model,
    speakers: turns.map((t) => t.characterId),
    postsCreated: turns.filter((t) => t.post).length,
    memoriesCreated: turns.filter((t) => t.memory).length,
    opinionsUpdated: turns.filter((t) => t.opinion).length,
    goalsUpdated: turns.filter((t) => t.goal).length,
    loreAuthored: turns.filter((t) => t.loreEntry).length,
    spinoffThreadsCreated: turns.filter((t) => t.spinoffThread).length,
    peerReinforcements: turns.filter((t) => t.peerReinforcement).length,
    chronicleCrystallized: Boolean(chronicle?.crystallized),
  });

  return {
    status: 'completed',
    threadId: thread.id,
    threadTitle: thread.title,
    provider: llm.info,
    chronicle: chronicle?.crystallized ? chronicle : null,
    turns,
  };
}
