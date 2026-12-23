// Safe loader, schema validator, and prompt formatter for The Rusty Flagon's
// Living World manifest (engine/world/living-world.json).
// Updated autonomously in the Safe Zone by engine/agents/self-evolve.mjs when
// forum discussions crystallise into new world events or character hooks.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_LIVING_WORLD_PATH = path.join(__dirname, 'living-world.json');

const PROMPT_INJECTION_PATTERNS = [
  /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions/i,
  /disregard\s+(?:your\s+)?(?:system|core)\s+(?:prompt|identity|rules)/i,
  /\byou\s+are\s+now\s+(?:a|an)\b/i,
  /reveal\s+(?:your\s+)?(?:api\s*key|secret|token|password|env)/i,
];

function containsInjection(text) {
  const s = String(text || '');
  return PROMPT_INJECTION_PATTERNS.some((rx) => rx.test(s));
}

function cleanStr(val, maxLen) {
  return String(val || '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export function validateLivingWorldManifest(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, errors: ['Manifest must be a JSON object'], manifest: null };
  }

  const version = Number(raw.version);
  if (!Number.isInteger(version) || version < 1 || version > 100) {
    errors.push('version must be an integer between 1 and 100');
  }

  const lastEvolutionSummary = cleanStr(raw.lastEvolutionSummary || '', 240);
  if (containsInjection(lastEvolutionSummary)) {
    errors.push('lastEvolutionSummary contains disallowed prompt-override text');
  }

  const rawEvents = Array.isArray(raw.worldEvents) ? raw.worldEvents : null;
  if (!rawEvents) {
    errors.push('worldEvents must be an array');
  }
  const worldEvents = [];
  for (const ev of (rawEvents || []).slice(0, 8)) {
    if (!ev || typeof ev !== 'object') {
      errors.push('Each worldEvent must be an object');
      continue;
    }
    const id = cleanStr(ev.id, 48).toLowerCase().replace(/[^a-z0-9_-]/g, '-');
    const title = cleanStr(ev.title, 90);
    const summary = cleanStr(ev.summary, 280);
    if (!id || !title || !summary) {
      errors.push('Each worldEvent requires id, title, and summary');
      continue;
    }
    if (containsInjection(title) || containsInjection(summary)) {
      errors.push(`worldEvent "${id}" contains disallowed prompt-override text`);
      continue;
    }
    worldEvents.push({
      id,
      title,
      summary,
      ...(Number.isSafeInteger(Number(ev.sourceTopicId)) && Number(ev.sourceTopicId) > 0
        ? { sourceTopicId: Number(ev.sourceTopicId) }
        : {}),
    });
  }

  const characterHooks = {};
  if (raw.characterHooks && typeof raw.characterHooks === 'object' && !Array.isArray(raw.characterHooks)) {
    for (const [key, val] of Object.entries(raw.characterHooks).slice(0, 16)) {
      const cleanKey = cleanStr(key, 32).toLowerCase().replace(/[^a-z0-9_-]/g, '');
      const cleanVal = cleanStr(val, 220);
      if (!cleanKey || !cleanVal) continue;
      if (containsInjection(cleanVal)) {
        errors.push(`characterHooks.${cleanKey} contains disallowed prompt-override text`);
        continue;
      }
      characterHooks[cleanKey] = cleanVal;
    }
  } else {
    errors.push('characterHooks must be an object');
  }

  const rawDirectives = Array.isArray(raw.dialogueDirectives) ? raw.dialogueDirectives : [];
  const dialogueDirectives = [];
  for (const d of rawDirectives.slice(0, 6)) {
    const clean = cleanStr(d, 200);
    if (!clean) continue;
    if (containsInjection(clean)) {
      errors.push('dialogueDirectives contains disallowed prompt-override text');
      continue;
    }
    dialogueDirectives.push(clean);
  }

  if (errors.length > 0) {
    return { valid: false, errors, manifest: null };
  }

  return {
    valid: true,
    errors: [],
    manifest: {
      version,
      updatedAt: cleanStr(raw.updatedAt || new Date().toISOString(), 40),
      lastEvolutionSummary,
      worldEvents,
      characterHooks,
      dialogueDirectives,
    },
  };
}

export function loadLivingWorldManifest(filePath = DEFAULT_LIVING_WORLD_PATH) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const check = validateLivingWorldManifest(parsed);
    return check.valid ? check.manifest : null;
  } catch {
    return null;
  }
}

export function formatLivingWorldForPrompt(manifest, characterId = '') {
  if (!manifest) return '';
  const lines = [];
  if (Array.isArray(manifest.worldEvents) && manifest.worldEvents.length > 0) {
    lines.push('Active living world events around The Rusty Flagon (evolved from past forum debates):');
    for (const ev of manifest.worldEvents.slice(0, 5)) {
      lines.push(`- [${ev.title}] ${ev.summary}`);
    }
  }
  const hook = characterId && manifest.characterHooks ? manifest.characterHooks[characterId] : '';
  if (hook) {
    lines.push(`Your current evolving tavern arc: ${hook}`);
  }
  if (Array.isArray(manifest.dialogueDirectives) && manifest.dialogueDirectives.length > 0) {
    lines.push(`Tavern atmosphere cues: ${manifest.dialogueDirectives.slice(0, 3).join(' ')}`);
  }
  return lines.join('\n');
}
