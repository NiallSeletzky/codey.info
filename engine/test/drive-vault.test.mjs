import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { TavernStore } from '../tavern/store.mjs';
import {
  DEFAULT_CODEY_DRIVE_VAULT_FOLDER_ID,
  assertSafeVaultFolderId,
  buildDriveServiceAccountJwt,
  chunkVaultText,
  compileCharacterJournal,
  runNpcDriveVaultSync,
} from '../tavern/drive-vault.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

test('drive-vault enforces Privacy Firewall against private/control Drive folder IDs', () => {
  assert.equal(assertSafeVaultFolderId(DEFAULT_CODEY_DRIVE_VAULT_FOLDER_ID), DEFAULT_CODEY_DRIVE_VAULT_FOLDER_ID);
  assert.throws(() => assertSafeVaultFolderId('1-lCoYONK3nxAEdI0lwyJGzdblnmUDYFp'), /Privacy firewall violation/);
  assert.throws(() => assertSafeVaultFolderId('1SdRna8rfONnN7VKA6kIR_xRhuR4_HJjT'), /Privacy firewall violation/);
  assert.throws(() => assertSafeVaultFolderId('1WQajnPcgSQUpDyUJiNwkzOOvrD-bJGln'), /Privacy firewall violation/);
  assert.throws(() => assertSafeVaultFolderId('bad id!'), /Invalid Google Drive vault folder ID/);
});

test('drive-vault exports character journals and indexes world lore in local mirror mode', async () => {
  const store = new TavernStore(':memory:');
  const mirrorDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codey-vault-mirror-'));
  try {
    const thread = store.listThreads({ limit: 1 })[0];
    const post = store.createPost({
      threadId: thread.id,
      authorId: 'nix',
      body: 'The Sunken Archive beneath the Rusty Flagon holds ledgers from three eras ago.',
    });
    store.applyAffectUpdate({
      characterId: 'mara',
      valenceDelta: 0.14,
      arousalDelta: 0.1,
      emotion: 'intrigued',
      triggerText: 'Nix mentioned the Sunken Archive',
      sourcePostId: post.id,
    });
    store.upsertOpinion({
      characterId: 'mara',
      topic: 'Sunken Archive',
      stance: 'Keep the cellar door locked until Aldric maps the wards.',
      polarity: -0.35,
      conviction: 0.6,
      sourcePostIds: [post.id],
      reason: 'Safety first behind the bar.',
    });

    // Drop a large world lore chapter into the mirror folder
    fs.writeFileSync(
      path.join(mirrorDir, 'world-lore-sunken-archive.md'),
      '# The Sunken Archive\n\nBeneath the hearthstone of The Rusty Flagon lies a vaulted library built by lantern-keepers who recorded every bargain struck at the common table. ' +
        'Aldric suspects the iron key behind Mara’s cider cask opens the upper gallery.\n',
      'utf8'
    );

    const summary = await runNpcDriveVaultSync({ store, mirrorDir });
    assert.equal(summary.mode, 'local_mirror');
    assert.ok(summary.exportedJournals.length >= 8);
    assert.ok(fs.existsSync(path.join(mirrorDir, 'journal-mara.md')));

    const maraJournal = fs.readFileSync(path.join(mirrorDir, 'journal-mara.md'), 'utf8');
    assert.match(maraJournal, /# Mara/);
    assert.match(maraJournal, /intrigued/);
    assert.match(maraJournal, /Sunken Archive/);

    const hits = store.searchVaultLore({ queryText: 'lantern-keepers cellar iron key', scope: 'world_lore' });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].docName, 'world-lore-sunken-archive.md');
    assert.match(hits[0].content, /lantern-keepers/);

    const stats = store.getStats();
    assert.ok(stats.opinions >= 1);
    assert.ok(stats.emotionEvents >= 1);
    assert.ok(stats.vaultLoreChunks >= 1);
  } finally {
    fs.rmSync(mirrorDir, { recursive: true, force: true });
    store.close();
  }
});

test('drive-vault supports Service Account JWT auth, in-place PATCH updates, and Google Docs lore export', async () => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const jwt = buildDriveServiceAccountJwt({
    client_email: 'codey-vault@example.iam.gserviceaccount.com',
    private_key: pem,
  });
  assert.equal(jwt.split('.').length, 3);

  const store = new TavernStore(':memory:');
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET' });
    if (String(url).includes('oauth2.googleapis.com/token')) {
      return { ok: true, status: 200, json: async () => ({ access_token: 'mock-sa-token' }) };
    }
    if (String(url).includes('/drive/v3/files?q=')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          files: [
            { id: 'existing-mara-id', name: 'journal-mara.md', mimeType: 'text/markdown', size: '512' },
            { id: 'lore-doc-1', name: 'Kingdom Chronicles', mimeType: 'application/vnd.google-apps.document' },
          ],
        }),
      };
    }
    if (String(url).includes('/upload/drive/v3/files/existing-mara-id')) {
      return { ok: true, status: 200, json: async () => ({ id: 'existing-mara-id', name: 'journal-mara.md' }) };
    }
    if (String(url).includes('/upload/drive/v3/files?uploadType=multipart')) {
      return { ok: true, status: 200, json: async () => ({ id: 'new-file-id', name: 'journal-new.md' }) };
    }
    if (String(url).includes('/files/lore-doc-1/export')) {
      return { ok: true, status: 200, text: async () => 'The Kingdom Chronicles describe the founding treaty of the Seven Lanterns.' };
    }
    if (String(url).includes('/files/existing-mara-id?alt=media')) {
      return { ok: true, status: 200, text: async () => '# Mara prior journal entry' };
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
  };

  try {
    const res = await runNpcDriveVaultSync({
      store,
      env: {
        CODEY_DRIVE_SERVICE_ACCOUNT_JSON: JSON.stringify({
          client_email: 'codey-vault@example.iam.gserviceaccount.com',
          private_key: pem,
        }),
      },
      fetchImpl,
    });
    assert.equal(res.mode, 'service_account');
    const maraUpload = res.exportedJournals.find((j) => j.characterId === 'mara');
    assert.equal(maraUpload.updated, true);
    assert.equal(maraUpload.id, 'existing-mara-id');
    assert.ok(calls.some((c) => c.method === 'PATCH' && c.url.includes('existing-mara-id')));

    const loreHits = store.searchVaultLore({ queryText: 'Seven Lanterns founding treaty', scope: 'world_lore' });
    assert.equal(loreHits.length, 1);
    assert.equal(loreHits[0].docName, 'Kingdom Chronicles');

    // Verify chunker splits long text cleanly and systemd timer/service are hardened
    assert.ok(chunkVaultText('A'.repeat(2100), { chunkSize: 800, overlap: 100 }).length >= 3);
    const svc = fs.readFileSync(path.join(REPO_ROOT, 'deploy/vps/systemd/codey-drive-vault.service'), 'utf8');
    const timer = fs.readFileSync(path.join(REPO_ROOT, 'deploy/vps/systemd/codey-drive-vault.timer'), 'utf8');
    assert.match(svc, /ProtectSystem=strict/);
    assert.match(svc, /PrivateTmp=true/);
    assert.match(svc, /drive-vault\.mjs/);
    assert.match(timer, /OnCalendar=/);

    // Quick compileCharacterJournal & prompt vaultLore injection check
    assert.match(compileCharacterJournal(store.getCharacter('aldric')), /# Aldric/);
    const { buildCharacterPrompts } = await import('../tavern/llm.mjs');
    const thread = store.listThreads({ limit: 1 })[0];
    const prompts = buildCharacterPrompts({
      character: store.getCharacter('aldric'),
      thread: store.getThread(thread.id),
      posts: store.getThread(thread.id).posts.slice(-3),
      memories: [],
      lore: [],
      relationships: [],
      vaultLore: loreHits,
    });
    assert.match(prompts.user, /Recalled deep world lore & Drive Vault archives/);
    assert.match(prompts.user, /Seven Lanterns/);
  } finally {
    store.close();
  }
});

test('drive-vault uses shared FLUX_DRIVE_BRIDGE_* OAuth2 credentials and optional read-only reference folders', async () => {
  const store = new TavernStore(':memory:');
  const refFolderId = '1SYcHAERNFvJ4YrAw6_h_BSR4nDl5dwbd';
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('oauth2.googleapis.com/token')) {
      return { ok: true, status: 200, json: async () => ({ access_token: 'mock-bridge-token' }) };
    }
    if (u.includes(DEFAULT_CODEY_DRIVE_VAULT_FOLDER_ID)) {
      return { ok: true, status: 200, json: async () => ({ files: [] }) };
    }
    if (u.includes(refFolderId)) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          files: [{ id: 'cisco-note-1', name: 'bgp-routing-notes.md', mimeType: 'text/markdown', size: '256' }],
        }),
      };
    }
    if (u.includes('/upload/drive/v3/files?uploadType=multipart')) {
      return { ok: true, status: 200, json: async () => ({ id: 'uploaded-journal-id', name: 'journal.md' }) };
    }
    if (u.includes('/files/cisco-note-1?alt=media')) {
      return { ok: true, status: 200, text: async () => '# BGP Notes\n\neBGP peering uses AS path loop prevention.' };
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
  };

  try {
    const res = await runNpcDriveVaultSync({
      store,
      env: {
        FLUX_DRIVE_BRIDGE_CLIENT_ID: 'cid.apps.googleusercontent.com',
        FLUX_DRIVE_BRIDGE_CLIENT_SECRET: 'csec',
        FLUX_DRIVE_BRIDGE_REFRESH_TOKEN: '1//refresh',
        CODEY_DRIVE_REFERENCE_FOLDER_IDS: refFolderId,
      },
      fetchImpl,
    });
    assert.equal(res.mode, 'oauth_refresh');
    assert.deepEqual(res.referenceFolderIds, [refFolderId]);
    const hits = store.searchVaultLore({ queryText: 'eBGP peering AS path', scope: 'world_lore' });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].docName, 'bgp-routing-notes.md');

    const svc = fs.readFileSync(path.join(REPO_ROOT, 'deploy/vps/systemd/codey-drive-vault.service'), 'utf8');
    assert.match(svc, /EnvironmentFile=-\/srv\/ai\/env\/flux-drive-bridge\.env/);
  } finally {
    store.close();
  }
});
