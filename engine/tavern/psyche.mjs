// Pure cognitive psyche module for deep persistent game NPCs in Codey.info.
// Implements:
//  1. 3D Affect / Emotion Model (valence, arousal, dominance) with per-character
//     baseline temperament, bounded per-turn emotional momentum, and exponential
//     time decay toward baseline.
//  2. Persistent Opinion Graph with normalized topic keys, bounded belief revision,
//     and structured revision audit support.
//  3. Prompt formatting so NPCs speak from their lived emotional state and defend
//     or revise real opinions across phpBB and Tavern discussions.

const finite = (n) => typeof n === 'number' && Number.isFinite(n);
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const round3 = (n) => Math.round(n * 1000) / 1000;

export const AFFECT_POLICY = Object.freeze({
  maxValenceStep: 0.35,
  maxArousalStep: 0.35,
  maxDominanceStep: 0.25,
  halfLifeHours: 36,
});

export const OPINION_POLICY = Object.freeze({
  maxPolarityShift: 0.55,
  maxConvictionShift: 0.35,
  minConviction: 0.1,
  maxConviction: 0.95,
  botOnlyMaxConviction: 0.82,
});

export const CHARACTER_PSYCHE_PROFILES = Object.freeze({
  'mcp-seeker': Object.freeze({
    affect: Object.freeze({
      ...AFFECT_POLICY,
      maxValenceStep: 0.55,
      maxArousalStep: 0.55,
      maxDominanceStep: 0.4,
      halfLifeHours: 16,
    }),
    opinion: Object.freeze({
      ...OPINION_POLICY,
      maxPolarityShift: 0.85,
      maxConvictionShift: 0.5,
    }),
  }),
});

export function getCharacterAffectPolicy(characterId) {
  return (characterId && CHARACTER_PSYCHE_PROFILES[characterId]?.affect) || AFFECT_POLICY;
}

export function getCharacterOpinionPolicy(characterId) {
  return (characterId && CHARACTER_PSYCHE_PROFILES[characterId]?.opinion) || OPINION_POLICY;
}

const EMOTION_POLARITY = Object.freeze({
  // Positive affect
  delighted: 1,
  enthusiastic: 1,
  inspired: 1,
  amused: 1,
  cheerful: 1,
  warm: 1,
  curious: 1,
  content: 1,
  proud: 1,
  fond: 1,
  electric: 1,
  mischievous: 1,
  wired: 1,
  // Neutral / reflective affect
  reflective: 0,
  observant: 0,
  attentive: 0,
  focused: 0,
  unhurried: 0,
  intrigued: 0,
  methodical: 0,
  grounded: 0,
  nostalgic: 0,
  alert: 0,
  restless: 0,
  impulsive: 0,
  feral: 0,
  // Negative / guarded affect
  sceptical: -1,
  skeptical: -1,
  guarded: -1,
  wary: -1,
  uneasy: -1,
  tense: -1,
  annoyed: -1,
  exasperated: -1,
  irritated: -1,
  provoked: -1,
  melancholy: -1,
  frustrated: -1,
  unruly: -1,
});

export function deriveBaselineAffect(baselineTraits = {}) {
  const warmth = finite(baselineTraits.warmth) ? baselineTraits.warmth : 0.6;
  const curiosity = finite(baselineTraits.curiosity) ? baselineTraits.curiosity : 0.65;
  const caution = finite(baselineTraits.caution) ? baselineTraits.caution : 0.5;
  const wit = finite(baselineTraits.wit) ? baselineTraits.wit : 0.55;
  const openness = finite(baselineTraits.openness) ? baselineTraits.openness : 0.65;

  const valence = round3(clamp((warmth - 0.5) * 0.7 + (openness - 0.5) * 0.25 - (caution - 0.5) * 0.25, -0.5, 0.5));
  const arousal = round3(clamp(0.42 + (curiosity - 0.5) * 0.35 + (wit - 0.5) * 0.2 - (caution - 0.5) * 0.15, 0.2, 0.8));
  const dominance = round3(clamp(0.5 + (wit - 0.5) * 0.25 + (caution - 0.5) * 0.15, 0.25, 0.8));

  return {
    valence,
    arousal,
    dominance,
    emotion: resolveEmotionLabel({ valence, arousal, dominance }),
  };
}

export function resolveEmotionLabel({ valence = 0, arousal = 0.5, dominance = 0.5 }, preferredLabel = '') {
  const cleanPref = String(preferredLabel || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z-]/g, '')
    .slice(0, 24);

  if (cleanPref && Object.hasOwn(EMOTION_POLARITY, cleanPref)) {
    const polarity = EMOTION_POLARITY[cleanPref];
    // Preserve nuanced LLM emotion word unless it starkly contradicts valence polarity.
    if (
      (polarity === 1 && valence >= -0.08) ||
      (polarity === -1 && valence <= 0.08) ||
      (polarity === 0 && Math.abs(valence) <= 0.45)
    ) {
      return cleanPref;
    }
  }

  if (valence >= 0.45) {
    if (arousal >= 0.65) return dominance >= 0.55 ? 'enthusiastic' : 'delighted';
    return arousal >= 0.45 ? 'amused' : 'warm';
  }
  if (valence >= 0.15) {
    if (arousal >= 0.62) return 'curious';
    return arousal >= 0.42 ? 'content' : 'reflective';
  }
  if (valence <= -0.45) {
    if (arousal >= 0.62) return dominance >= 0.52 ? 'exasperated' : 'uneasy';
    return dominance >= 0.52 ? 'annoyed' : 'melancholy';
  }
  if (valence <= -0.15) {
    if (arousal >= 0.6) return dominance >= 0.5 ? 'irritated' : 'wary';
    return dominance >= 0.5 ? 'sceptical' : 'guarded';
  }
  if (arousal >= 0.62) return 'intrigued';
  if (arousal <= 0.36) return 'unhurried';
  return 'observant';
}

export function decayAffect(current, baseline, elapsedMs = 0, policy = AFFECT_POLICY) {
  const base = baseline || deriveBaselineAffect();
  if (!current) return { ...base };
  const safeMs = Math.max(0, Number(elapsedMs) || 0);
  if (safeMs === 0 || !finite(policy.halfLifeHours) || policy.halfLifeHours <= 0) {
    return {
      valence: round3(clamp(Number(current.valence) || 0, -1, 1)),
      arousal: round3(clamp(Number(current.arousal) || 0.5, 0, 1)),
      dominance: round3(clamp(Number(current.dominance) || 0.5, 0, 1)),
      emotion: current.emotion || resolveEmotionLabel(current),
    };
  }
  const elapsedHours = safeMs / (1000 * 60 * 60);
  const retention = Math.pow(0.5, elapsedHours / policy.halfLifeHours);
  const valence = round3(clamp(base.valence + (current.valence - base.valence) * retention, -1, 1));
  const arousal = round3(clamp(base.arousal + (current.arousal - base.arousal) * retention, 0, 1));
  const dominance = round3(clamp(base.dominance + (current.dominance - base.dominance) * retention, 0, 1));
  return {
    valence,
    arousal,
    dominance,
    emotion: resolveEmotionLabel({ valence, arousal, dominance }, retention > 0.72 ? current.emotion : ''),
  };
}

export function computeNextAffect({
  current = null,
  baseline = null,
  delta = {},
  elapsedMs = 0,
  preferredLabel = '',
  policy = AFFECT_POLICY,
} = {}) {
  const base = baseline || deriveBaselineAffect();
  const decayed = decayAffect(current || base, base, elapsedMs, policy);

  const rawV = finite(delta.valenceDelta) ? delta.valenceDelta : 0;
  const rawA = finite(delta.arousalDelta) ? delta.arousalDelta : 0;
  const rawD = finite(delta.dominanceDelta) ? delta.dominanceDelta : 0;

  const appliedValence = round3(clamp(rawV, -policy.maxValenceStep, policy.maxValenceStep));
  const appliedArousal = round3(clamp(rawA, -policy.maxArousalStep, policy.maxArousalStep));
  const appliedDominance = round3(clamp(rawD, -policy.maxDominanceStep, policy.maxDominanceStep));

  const valence = round3(clamp(decayed.valence + appliedValence, -1, 1));
  const arousal = round3(clamp(decayed.arousal + appliedArousal, 0, 1));
  const dominance = round3(clamp(decayed.dominance + appliedDominance, 0, 1));
  const emotion = resolveEmotionLabel({ valence, arousal, dominance }, preferredLabel);

  return {
    valence,
    arousal,
    dominance,
    emotion,
    appliedDeltas: {
      valenceDelta: appliedValence,
      arousalDelta: appliedArousal,
      dominanceDelta: appliedDominance,
    },
  };
}

export function normalizeTopicKey(topic) {
  const clean = String(topic || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  if (!clean || clean.length < 2) {
    throw new Error('Opinion topic must contain at least 2 alphanumeric characters');
  }
  return clean;
}

export function computeNextOpinion({ existing = null, proposal = {}, maxConviction = OPINION_POLICY.maxConviction, policy = OPINION_POLICY } = {}) {
  const topicLabel = String(proposal.topic || '').trim().replace(/\s+/g, ' ').slice(0, 96);
  const stance = String(proposal.stance || '').trim().replace(/\s+/g, ' ').slice(0, 280);
  if (!topicLabel || !stance) {
    throw new Error('Opinion requires both topic and stance');
  }
  const topicKey = normalizeTopicKey(topicLabel);
  const cap = clamp(finite(maxConviction) ? maxConviction : policy.maxConviction, policy.minConviction, policy.maxConviction);
  const targetPolarity = round3(clamp(finite(proposal.polarity) ? proposal.polarity : 0, -1, 1));
  const targetConviction = round3(clamp(finite(proposal.conviction) ? proposal.conviction : 0.5, policy.minConviction, cap));

  if (!existing) {
    return {
      topicKey,
      topicLabel,
      stance,
      polarity: targetPolarity,
      conviction: targetConviction,
      revisionCount: 0,
      changed: true,
    };
  }

  const polarityStep = clamp(targetPolarity - existing.polarity, -policy.maxPolarityShift, policy.maxPolarityShift);
  const convictionStep = clamp(targetConviction - existing.conviction, -policy.maxConvictionShift, policy.maxConvictionShift);
  const polarity = round3(clamp(existing.polarity + polarityStep, -1, 1));
  const conviction = round3(clamp(existing.conviction + convictionStep, policy.minConviction, cap));
  const changed =
    stance !== existing.stance ||
    Math.abs(polarity - existing.polarity) >= 0.01 ||
    Math.abs(conviction - existing.conviction) >= 0.01;

  return {
    topicKey,
    topicLabel: topicLabel || existing.topicLabel,
    stance,
    polarity,
    conviction,
    revisionCount: changed ? (Number(existing.revisionCount) || 0) + 1 : Number(existing.revisionCount) || 0,
    changed,
  };
}

function describePolarity(polarity) {
  if (polarity >= 0.55) return 'strongly favours';
  if (polarity >= 0.18) return 'leans positive on';
  if (polarity <= -0.55) return 'strongly opposes';
  if (polarity <= -0.18) return 'sceptical of';
  return 'torn/nuanced on';
}

export function formatPsycheForPrompt({ affect = null, opinions = [] } = {}) {
  const lines = [];
  if (affect) {
    const vStr = affect.valence >= 0 ? `+${affect.valence.toFixed(2)}` : affect.valence.toFixed(2);
    lines.push(
      `Live emotional state: ${affect.emotion} (valence=${vStr}, energy/arousal=${affect.arousal.toFixed(2)}, poise=${affect.dominance.toFixed(2)})${affect.triggerText ? ` — triggered by: "${affect.triggerText}"` : ''}.`
    );
  }
  if (Array.isArray(opinions) && opinions.length > 0) {
    lines.push('Held opinions you have formed from prior discussions (defend, nuance, or genuinely revise with evidence):');
    for (const op of opinions.slice(0, 6)) {
      const pct = Math.round((Number(op.conviction) || 0.5) * 100);
      const rev = op.revisionCount > 0 ? `, revised ${op.revisionCount}x` : '';
      lines.push(
        `- [${op.topicLabel}] (${describePolarity(op.polarity)}, conviction=${pct}%${rev}): ${op.stance}`
      );
    }
  }
  return lines.join('\n');
}

export function classifyRelationshipDynamic({ trust = 0, affinity = 0, interactions = 0 } = {}) {
  const t = finite(trust) ? clamp(trust, -1, 1) : 0;
  const a = finite(affinity) ? clamp(affinity, -1, 1) : 0;
  const count = Math.max(0, Number(interactions) || 0);
  const tension = round3(clamp((Math.max(0, -t) * 0.55 + Math.max(0, -a) * 0.45 + Math.abs(t - a) * 0.25), 0, 1));

  if (t >= 0.45 && a >= 0.45) {
    return { archetype: 'confidant', tension, label: 'confidant' };
  }
  if (t >= 0.35 && a >= 0.15) {
    return { archetype: 'trusted_ally', tension, label: 'trusted ally' };
  }
  if (t >= 0.3 && a <= -0.15) {
    return { archetype: 'respected_rival', tension, label: 'respected rival' };
  }
  if (a >= 0.3 && t <= 0.05) {
    return { archetype: 'playful_foil', tension, label: 'playful foil' };
  }
  if (t <= -0.25 && a <= -0.25) {
    return { archetype: 'rival', tension, label: 'rival' };
  }
  if (t <= -0.15 || a <= -0.15) {
    return { archetype: 'wary', tension, label: 'wary acquaintance' };
  }
  if (count >= 3) {
    return { archetype: 'familiar_regular', tension, label: 'familiar regular' };
  }
  return { archetype: 'acquaintance', tension, label: 'acquaintance' };
}

export function formatRelationshipsForPrompt(relationships = []) {
  if (!Array.isArray(relationships) || relationships.length === 0) {
    return '- (no established relationships with thread participants yet)';
  }
  return relationships
    .slice(0, 8)
    .map((r) => {
      const dyn = r.dynamic || classifyRelationshipDynamic(r);
      const tensionPart = dyn.tension >= 0.25 ? `, tension=${dyn.tension.toFixed(2)}` : '';
      return `- ${r.targetName || r.targetId} (${r.targetId}) [${dyn.label}, trust=${r.trust}, affinity=${r.affinity}${tensionPart}]${r.note ? ` — ${r.note}` : ''}`;
    })
    .join('\n');
}

export function formatGoalsForPrompt(goals = []) {
  const active = (Array.isArray(goals) ? goals : []).filter((g) => g && g.status === 'active');
  if (active.length === 0) return '';
  return active
    .slice(0, 4)
    .map((g) => `- [${g.goalKey}] ${g.goal}${g.progress ? ` (progress: ${g.progress})` : ''}`)
    .join('\n');
}

