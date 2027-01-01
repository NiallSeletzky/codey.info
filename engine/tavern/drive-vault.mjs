#!/usr/bin/env node
// Zero-dependency Node 22 Google Drive Deep Memory & Lore Vault for Codey.info NPCs.
// Canonical public game vault folder:
//   My Drive / 01_PUBLIC_REFERENCE_LIBRARY / 06_Codey_NPC_Vault (1d6tx_hzWA0wYsTen7Bufdt6NcA8hHNkw)
//
// HARD PRIVACY FIREWALL INVARIANT:
//   - Refuses to read or write 02_PRIVATE_VAULTS or 00_NEO_CONTROL so private health,
//     finance, or corporate files can NEVER leak into public game NPCs.
//   - Supports 3 zero-dependency modes: Service Account JWT, OAuth2 refresh token,
//     or local mirror directory (CODEY_DRIVE_MIRROR_DIR).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TavernStore } from './store.mjs';

export const DEFAULT_CODEY_DRIVE_VAULT_FOLDER_ID = '1d6tx_hzWA0wYsTen7Bufdt6NcA8hHNkw';

export const FORBIDDEN_PRIVATE_FOLDER_IDS = Object.freeze(
  new Set([
    '1-lCoYONK3nxAEdI0lwyJGzdblnmUDYFp', // 02_PRIVATE_VAULTS
    '1SdRna8rfONnN7VKA6kIR_xRhuR4_HJjT', // 00_NEO_CONTROL
    '1WQajnPcgSQUpDyUJiNwkzOOvrD-bJGln', // 05_Encrypted_VPS_Backups
  ])
);

const GOOGLE_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const GOOGLE_DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';
const GOOGLE_DOC_MIME = 'application/vnd.google-apps.document';
const TEXT_EXT_RE = /\.(md|txt|json)$/i;
const MAX_DOC_BYTES = 2 * 1024 * 1024; // 2 MB per lore doc

function base64Url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

export function assertSafeVaultFolderId(folderId) {
  const clean = String(folderId || '').trim();
  if (!clean || !/^[A-Za-z0-9_-]{8,128}$/.test(clean)) {
    throw new Error('Invalid Google Drive vault folder ID.');
  }
  if (FORBIDDEN_PRIVATE_FOLDER_IDS.has(clean)) {
    throw new Error(
      `Privacy firewall violation: folder "${clean}" is a private/control vault and cannot be used for public NPC storage.`
    );
  }
  return clean;
}

export function buildDriveServiceAccountJwt(saCredentials, { nowSec = Math.floor(Date.now() / 1000) } = {}) {
  if (!saCredentials?.client_email || !saCredentials?.private_key) {
    throw new Error('Invalid Google Service Account JSON (missing client_email or private_key).');
  }
  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64Url(
    JSON.stringify({
      iss: saCredentials.client_email,
      scope: 'https://www.googleapis.com/auth/drive',
      aud: saCredentials.token_uri || GOOGLE_OAUTH_TOKEN_URL,
      iat: nowSec,
      exp: nowSec + 3600,
    })
  );
  const signingInput = `${header}.${payload}`;
  const signature = crypto.sign('RSA-SHA256', Buffer.from(signingInput), saCredentials.private_key);
  return `${signingInput}.${base64Url(signature)}`;
}

async function resolveDriveAccessToken({ env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const clientId = String(env.FLUX_DRIVE_BRIDGE_CLIENT_ID || env.GOOGLE_DRIVE_CLIENT_ID || '').trim();
  const clientSecret = String(env.FLUX_DRIVE_BRIDGE_CLIENT_SECRET || env.GOOGLE_DRIVE_CLIENT_SECRET || '').trim();
  const refreshToken = String(env.FLUX_DRIVE_BRIDGE_REFRESH_TOKEN || env.GOOGLE_DRIVE_REFRESH_TOKEN || '').trim();
  if (clientId && clientSecret && refreshToken) {
    const res = await fetchImpl(GOOGLE_OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }).toString(),
    });
    const data = await res.json();
    if (!res.ok || !data?.access_token) {
      throw new Error(`Drive OAuth refresh failed (HTTP ${res.status})`);
    }
    return { accessToken: data.access_token, authMode: 'oauth_refresh' };
  }

  const saPath = String(
    env.CODEY_DRIVE_SERVICE_ACCOUNT_FILE ||
      env.FLUX_DRIVE_BRIDGE_SA_FILE ||
      env.GOOGLE_DRIVE_SERVICE_ACCOUNT_FILE ||
      ''
  ).trim();
  const saRaw = String(env.CODEY_DRIVE_SERVICE_ACCOUNT_JSON || env.GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON || '').trim();

  if (saPath || saRaw) {
    const creds = JSON.parse(saRaw || fs.readFileSync(saPath, 'utf8'));
    const assertion = buildDriveServiceAccountJwt(creds);
    const res = await fetchImpl(creds.token_uri || GOOGLE_OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }).toString(),
    });
    const data = await res.json();
    if (!res.ok || !data?.access_token) {
      throw new Error(`Drive Service Account token exchange failed (HTTP ${res.status})`);
    }
    return { accessToken: data.access_token, authMode: 'service_account' };
  }

  return { accessToken: '', authMode: 'none' };
}

export function chunkVaultText(text, { chunkSize = 800, overlap = 120 } = {}) {
  const clean = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!clean) return [];
  if (clean.length <= chunkSize) return [clean];
  const chunks = [];
  let start = 0;
  while (start < clean.length) {
    let end = Math.min(clean.length, start + chunkSize);
    if (end < clean.length) {
      const breakAt = clean.lastIndexOf('\n', end);
      if (breakAt > start + chunkSize * 0.55) end = breakAt;
    }
    const piece = clean.slice(start, end).trim();
    if (piece) chunks.push(piece);
    if (end >= clean.length) break;
    start = Math.max(start + 1, end - overlap);
  }
  return chunks;
}

export function compileCharacterJournal(character, { generatedAt = new Date().toISOString() } = {}) {
  const affect = character.affect || null;
  const opinions = Array.isArray(character.opinions) ? character.opinions : [];
  const memories = Array.isArray(character.memories) ? character.memories.filter((m) => m.status === 'active') : [];
  const relationships = Array.isArray(character.relationships) ? character.relationships : [];
  const recentEmotions = Array.isArray(character.recentEmotions) ? character.recentEmotions : [];

  const lines = [
    `# ${character.name} (${character.role}) — Persistent NPC Journal`,
    '',
    `- **Character ID:** \`${character.id}\``,
    `- **Core Identity:** ${(character.coreTraits || []).join(', ')}`,
    `- **Snapshot Time:** ${generatedAt}`,
    `- **Current Traits:** \`${JSON.stringify(character.currentTraits || {})}\``,
    '',
    '## Live Emotional State',
    affect
      ? `- **Emotion:** ${affect.emotion} (valence=${affect.valence}, arousal=${affect.arousal}, dominance=${affect.dominance})${affect.triggerText ? ` — Trigger: ${affect.triggerText}` : ''}`
      : `- **Mood:** ${character.mood || 'observant'}`,
  ];

  if (recentEmotions.length > 0) {
    lines.push('', '### Recent Emotional Shifts');
    for (const ev of recentEmotions.slice(0, 10)) {
      lines.push(
        `- ${ev.fromEmotion} -> **${ev.toEmotion}** (Δv=${ev.valenceDelta}, Δa=${ev.arousalDelta})${ev.triggerText ? `: ${ev.triggerText}` : ''}`
      );
    }
  }

  lines.push('', '## Held Opinions');
  if (opinions.length === 0) {
    lines.push('- (No recorded opinions yet)');
  } else {
    for (const op of opinions.slice(0, 20)) {
      lines.push(
        `- **${op.topicLabel}** (polarity=${op.polarity}, conviction=${Math.round(op.conviction * 100)}%, revisions=${op.revisionCount}): ${op.stance}`
      );
    }
  }

  lines.push('', '## Relationships');
  if (relationships.length === 0) {
    lines.push('- (No established relationships yet)');
  } else {
    for (const rel of relationships.slice(0, 15)) {
      lines.push(
        `- **${rel.targetName || rel.targetId}** (trust=${rel.trust}, affinity=${rel.affinity}, interactions=${rel.interactions})${rel.note ? ` — ${rel.note}` : ''}`
      );
    }
  }

  lines.push('', '## Active Memories');
  if (memories.length === 0) {
    lines.push('- (No active memories yet)');
  } else {
    for (const mem of memories.slice(0, 35)) {
      lines.push(`- [${mem.kind}, conf=${mem.confidence}] ${mem.text}`);
    }
  }

  return `${lines.join('\n')}\n`;
}

async function listDriveFolderFiles({ accessToken, folderId, fetchImpl }) {
  const q = encodeURIComponent(`'${folderId}' in parents and trashed = false`);
  const fields = encodeURIComponent('files(id,name,mimeType,size,modifiedTime)');
  const url = `${GOOGLE_DRIVE_API_BASE}/files?q=${q}&fields=${fields}&pageSize=100`;
  const res = await fetchImpl(url, {
    headers: { authorization: `Bearer ${accessToken}` },
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(`Drive list failed (HTTP ${res.status}): ${data?.error?.message || 'unknown'}`);
  }
  return Array.isArray(data.files) ? data.files : [];
}

async function upsertDriveTextFile({ accessToken, folderId, existingFileId = null, name, content, fetchImpl }) {
  const boundary = `codey_vault_${crypto.randomBytes(8).toString('hex')}`;
  const metadata = existingFileId
    ? { name, mimeType: 'text/markdown' }
    : { name, parents: [folderId], mimeType: 'text/markdown' };
  const body = [
    `--${boundary}`,
    'Content-Type: application/json; charset=UTF-8',
    '',
    JSON.stringify(metadata),
    `--${boundary}`,
    'Content-Type: text/markdown; charset=UTF-8',
    '',
    content,
    `--${boundary}--`,
  ].join('\r\n');

  const url = existingFileId
    ? `${GOOGLE_DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(existingFileId)}?uploadType=multipart&fields=id,name,modifiedTime`
    : `${GOOGLE_DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=id,name,modifiedTime`;

  const res = await fetchImpl(url, {
    method: existingFileId ? 'PATCH' : 'POST',
    headers: {
      authorization: `Bearer ${accessToken}`,
      'content-type': `multipart/related; boundary=${boundary}`,
    },
    body,
  });
  const data = await res.json();
  if (!res.ok || !data?.id) {
    throw new Error(`Drive upsert failed for ${name} (HTTP ${res.status})`);
  }
  return { id: data.id, name: data.name || name, updated: Boolean(existingFileId) };
}

async function downloadDriveFileText({ accessToken, file, fetchImpl }) {
  const url =
    file.mimeType === GOOGLE_DOC_MIME
      ? `${GOOGLE_DRIVE_API_BASE}/files/${encodeURIComponent(file.id)}/export?mimeType=text/plain`
      : `${GOOGLE_DRIVE_API_BASE}/files/${encodeURIComponent(file.id)}?alt=media`;
  const res = await fetchImpl(url, {
    headers: { authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) {
    throw new Error(`Drive download failed for ${file.name} (HTTP ${res.status})`);
  }
  return (await res.text()).slice(0, MAX_DOC_BYTES);
}

export async function runNpcDriveVaultSync({
  store,
  env = process.env,
  fetchImpl = globalThis.fetch,
  folderId = env.CODEY_DRIVE_VAULT_FOLDER_ID || DEFAULT_CODEY_DRIVE_VAULT_FOLDER_ID,
  referenceFolderIds = env.CODEY_DRIVE_REFERENCE_FOLDER_IDS || '',
  mirrorDir = env.CODEY_DRIVE_MIRROR_DIR || '',
  exportJournals = true,
  importLore = true,
  nowMs = Date.now(),
} = {}) {
  const safeFolderId = assertSafeVaultFolderId(folderId);
  const extraFolders = (
    Array.isArray(referenceFolderIds)
      ? referenceFolderIds
      : String(referenceFolderIds || '').split(',')
  )
    .map((id) => String(id || '').trim())
    .filter(Boolean)
    .map((id) => assertSafeVaultFolderId(id))
    .filter((id) => id !== safeFolderId);
  const summary = {
    mode: 'none',
    folderId: safeFolderId,
    referenceFolderIds: extraFolders,
    exportedJournals: [],
    indexedLoreDocs: [],
    warnings: [],
    stats: null,
  };

  const residents = store.listCharacters({ kind: 'resident' });
  const cleanMirror = String(mirrorDir || '').trim();

  if (cleanMirror) {
    summary.mode = 'local_mirror';
    fs.mkdirSync(cleanMirror, { recursive: true });
    if (exportJournals) {
      for (const res of residents) {
        const full = store.getCharacter(res.id);
        const filename = `journal-${res.id}.md`;
        const content = compileCharacterJournal(full, { generatedAt: new Date(nowMs).toISOString() });
        fs.writeFileSync(path.join(cleanMirror, filename), content, 'utf8');
        summary.exportedJournals.push({ characterId: res.id, filename, bytes: Buffer.byteLength(content) });
      }
    }
    if (importLore) {
      const entries = fs.readdirSync(cleanMirror, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || !TEXT_EXT_RE.test(entry.name)) continue;
        const fullPath = path.join(cleanMirror, entry.name);
        const raw = fs.readFileSync(fullPath, 'utf8').slice(0, MAX_DOC_BYTES);
        const isJournal = entry.name.startsWith('journal-');
        const charIdMatch = isJournal ? entry.name.match(/^journal-([a-z0-9-]+)\.md$/i) : null;
        const chunks = chunkVaultText(raw);
        if (chunks.length === 0) continue;
        store.replaceVaultDocChunks({
          docId: `mirror:${entry.name}`,
          docName: entry.name,
          scope: isJournal ? 'journal' : 'world_lore',
          characterId: charIdMatch ? charIdMatch[1] : null,
          chunks,
          nowMs,
        });
        summary.indexedLoreDocs.push({ docName: entry.name, scope: isJournal ? 'journal' : 'world_lore', chunks: chunks.length });
      }
    }
    summary.stats = store.getVaultStats();
    return summary;
  }

  const { accessToken, authMode } = await resolveDriveAccessToken({ env, fetchImpl });
  if (!accessToken) {
    summary.warnings.push('No Google Drive credentials or CODEY_DRIVE_MIRROR_DIR configured; skipping sync.');
    summary.stats = store.getVaultStats();
    return summary;
  }

  summary.mode = authMode;
  const remoteFiles = await listDriveFolderFiles({ accessToken, folderId: safeFolderId, fetchImpl });
  const byName = new Map(remoteFiles.map((f) => [f.name, f]));

  if (exportJournals) {
    for (const res of residents) {
      const full = store.getCharacter(res.id);
      const filename = `journal-${res.id}.md`;
      const content = compileCharacterJournal(full, { generatedAt: new Date(nowMs).toISOString() });
      const existing = byName.get(filename);
      const uploaded = await upsertDriveTextFile({
        accessToken,
        folderId: safeFolderId,
        existingFileId: existing?.id || null,
        name: filename,
        content,
        fetchImpl,
      });
      summary.exportedJournals.push({ characterId: res.id, ...uploaded });
    }
  }

  if (importLore) {
    const allLoreFiles = [...remoteFiles];
    for (const refFolderId of extraFolders) {
      try {
        const refFiles = await listDriveFolderFiles({ accessToken, folderId: refFolderId, fetchImpl });
        allLoreFiles.push(...refFiles);
      } catch (err) {
        summary.warnings.push(`Failed to list reference folder ${refFolderId}: ${err.message}`);
      }
    }

    for (const file of allLoreFiles) {
      const isSupported = file.mimeType === GOOGLE_DOC_MIME || TEXT_EXT_RE.test(file.name || '');
      if (!isSupported) continue;
      if (Number(file.size || 0) > MAX_DOC_BYTES) {
        summary.warnings.push(`Skipped oversized vault file: ${file.name}`);
        continue;
      }
      try {
        const raw = await downloadDriveFileText({ accessToken, file, fetchImpl });
        const isJournal = String(file.name || '').startsWith('journal-');
        const charIdMatch = isJournal ? String(file.name).match(/^journal-([a-z0-9-]+)\.md$/i) : null;
        const chunks = chunkVaultText(raw);
        if (chunks.length === 0) continue;
        store.replaceVaultDocChunks({
          docId: `drive:${file.id}`,
          docName: file.name,
          scope: isJournal ? 'journal' : 'world_lore',
          characterId: charIdMatch ? charIdMatch[1] : null,
          chunks,
          nowMs,
        });
        summary.indexedLoreDocs.push({ docId: file.id, docName: file.name, chunks: chunks.length });
      } catch (err) {
        summary.warnings.push(`Failed to index ${file.name}: ${err.message}`);
      }
    }
  }

  summary.stats = store.getVaultStats();
  return summary;
}

const __filename = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const dbPath =
    process.env.TAVERN_DB_PATH ||
    path.join(path.dirname(__filename), '..', 'data', 'tavern.db');
  const store = new TavernStore(dbPath);
  try {
    const result = await runNpcDriveVaultSync({ store });
    console.log(JSON.stringify(result, null, 2));
  } finally {
    store.close();
  }
}
