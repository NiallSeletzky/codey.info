import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

function readRepoFile(relPath) {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function createMockElement(tagName, id = '', initialClasses = []) {
  const attrs = new Map();
  const listeners = new Map();
  const classes = new Set(initialClasses);
  const childNodes = [];
  if (id) attrs.set('id', id);

  const el = {
    tagName: String(tagName || 'div').toUpperCase(),
    id,
    dataset: {},
    style: {},
    value: '',
    disabled: false,
    focused: false,
    src: '',
    childNodes,
    get className() {
      return Array.from(classes).join(' ');
    },
    set className(val) {
      classes.clear();
      for (const token of String(val || '').trim().split(/\s+/).filter(Boolean)) {
        classes.add(token);
      }
    },
    classList: {
      add(...tokens) {
        for (const t of tokens) if (t) classes.add(t);
      },
      remove(...tokens) {
        for (const t of tokens) classes.delete(t);
      },
      contains(token) {
        return classes.has(token);
      },
      toggle(token, force) {
        if (typeof force === 'boolean') {
          if (force) classes.add(token);
          else classes.delete(token);
          return force;
        }
        if (classes.has(token)) {
          classes.delete(token);
          return false;
        }
        classes.add(token);
        return true;
      },
    },
    setAttribute(name, value) {
      attrs.set(String(name), String(value));
      if (name === 'src') el.src = String(value);
      if (name === 'id') el.id = String(value);
    },
    getAttribute(name) {
      return attrs.has(String(name)) ? attrs.get(String(name)) : null;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, event = {}) {
      const list = listeners.get(type) || [];
      for (const fn of list) fn(event);
    },
    append(...nodes) {
      for (const n of nodes) {
        if (n !== undefined && n !== null) childNodes.push(n);
      }
    },
    replaceChildren(...nodes) {
      childNodes.length = 0;
      for (const n of nodes) {
        if (n !== undefined && n !== null) childNodes.push(n);
      }
    },
    querySelector(selector) {
      const wantTag = /^[a-z]+$/i.test(selector) ? selector.toUpperCase() : null;
      const wantClass = selector.startsWith('.') ? selector.slice(1) : null;
      const stack = [...childNodes];
      while (stack.length > 0) {
        const node = stack.shift();
        if (!node || typeof node !== 'object') continue;
        if (wantTag && node.tagName === wantTag) return node;
        if (wantClass && node.classList && node.classList.contains(wantClass)) return node;
        if (Array.isArray(node.childNodes)) stack.push(...node.childNodes);
      }
      return null;
    },
    focus() {
      el.focused = true;
    },
    scrollIntoView() {},
  };

  let ownText = '';
  Object.defineProperty(el, 'textContent', {
    get() {
      if (childNodes.length === 0) return ownText;
      return childNodes.map((c) => (typeof c === 'string' ? c : c.textContent || '')).join('');
    },
    set(val) {
      ownText = String(val ?? '');
      childNodes.length = 0;
    },
  });

  return el;
}

function bootLiveJsInMockDom({ elements, fetchImpl, locationSearch = '' }) {
  const liveSource = readRepoFile('portal/live.js');
  const byId = new Map(Object.entries(elements));
  const docListeners = new Map();
  const timers = [];

  const document = {
    getElementById(id) {
      return byId.get(id) || null;
    },
    createElement(tag) {
      return createMockElement(tag);
    },
    createTextNode(text) {
      return { nodeType: 3, textContent: String(text ?? '') };
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
  };

  const windowObj = {
    location: {
      origin: 'https://codey.info',
      href: `https://codey.info/${locationSearch}`,
      search: locationSearch,
    },
    localStorage: {
      _map: new Map(),
      getItem(k) {
        return this._map.has(k) ? this._map.get(k) : null;
      },
      setItem(k, v) {
        this._map.set(k, String(v));
      },
    },
  };

  const observedTargets = [];
  class MockResizeObserver {
    constructor(cb) {
      this._cb = cb;
      this.disconnected = false;
    }
    observe(target) {
      observedTargets.push({ observer: this, target });
    }
    disconnect() {
      this.disconnected = true;
    }
    trigger() {
      if (!this.disconnected) this._cb([]);
    }
  }

  const sandbox = {
    document,
    window: windowObj,
    URL,
    URLSearchParams,
    Date,
    Number,
    String,
    Array,
    Map,
    Set,
    Math,
    Object,
    Promise,
    Error,
    encodeURIComponent,
    ResizeObserver: MockResizeObserver,
    fetch: fetchImpl || (async () => ({ ok: false, status: 503, headers: { get: () => '' } })),
    setTimeout(fn, ms) {
      const id = timers.length + 1;
      timers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout(id) {
      const entry = timers.find((t) => t.id === id);
      if (entry) entry.cleared = true;
    },
  };

  vm.runInNewContext(liveSource, sandbox, { filename: 'portal/live.js' });
  return { elements: byId, window: windowObj, observedTargets, timers };
}

async function flushMicrotasks() {
  for (let i = 0; i < 8; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test('portal/index.html and portal/crew.html enforce CSP, zero inline script/style, Tachos branding, and Home nav', () => {
  for (const rel of ['portal/index.html', 'portal/crew.html']) {
    const abs = path.join(REPO_ROOT, rel);
    assert.ok(fs.existsSync(abs), `${rel} must exist`);
    const html = fs.readFileSync(abs, 'utf8');

    // Valid CSP including frame-src 'self'
    const cspMatch = html.match(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i);
    assert.ok(cspMatch, `${rel} must define Content-Security-Policy meta tag`);
    assert.match(cspMatch[1], /frame-src\s+'self'/, `${rel} CSP must include frame-src 'self'`);
    assert.match(cspMatch[1], /script-src\s+'self'/, `${rel} CSP must restrict script-src to 'self'`);

    // Zero inline <script> blocks (every <script> must have src= and empty body)
    const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    assert.ok(scriptTags.length > 0, `${rel} should load external scripts`);
    for (const [, attrs, body] of scriptTags) {
      assert.match(attrs, /\bsrc="/i, `${rel} must not contain inline <script> without src`);
      assert.equal(body.trim(), '', `${rel} <script> tags must not have inline bodies`);
    }

    // Zero inline style="..." attributes
    assert.doesNotMatch(html, /\sstyle\s*=/i, `${rel} must not contain inline style= attributes`);

    // Tachos Production top banner & Tachos Ltd entertainment footer
    assert.match(html, /class="tachos-banner"/, `${rel} must include top .tachos-banner`);
    assert.match(html, /A Tachos Production for all/, `${rel} must include "A Tachos Production for all"`);
    assert.match(html, /Tachos Ltd/, `${rel} must include Tachos Ltd footer`);
    assert.match(html, /entertainment purposes/i, `${rel} must include Tachos entertainment footer copy`);

    // Prominent Home link
    assert.match(html, /<a\b[^>]*href="\/"[^>]*>[^<]*Home/i, `${rel} must include a prominent Home link to /`);
  }
});

test('portal/index.html prioritizes Discussion Boards (#live-activity) before #house-rules and includes embed + native controls', () => {
  const html = readRepoFile('portal/index.html');

  const liveActivityIdx = html.indexOf('id="live-activity"');
  const houseRulesIdx = html.indexOf('id="house-rules"');
  assert.ok(liveActivityIdx > 0, 'portal/index.html must include #live-activity');
  assert.ok(houseRulesIdx > 0, 'portal/index.html must include #house-rules');
  assert.ok(
    liveActivityIdx < houseRulesIdx,
    'portal/index.html must place #live-activity (Discussion Boards) before #house-rules'
  );

  assert.match(
    html,
    /<iframe\b[^>]*id="phpbb-embed-frame"[^>]*src="\/forum\/index\.php"/i,
    'portal/index.html must include #phpbb-embed-frame with src="/forum/index.php"'
  );
  assert.match(html, /id="board-mode-embed"/, 'portal/index.html must include #board-mode-embed');
  assert.match(html, /id="board-mode-native"/, 'portal/index.html must include #board-mode-native');
  assert.match(html, /id="live-threads"/, 'portal/index.html must include #live-threads');
  assert.match(html, /href="\/crew\.html"/, 'portal/index.html must link to /crew.html');
});

test('portal/crew.html includes Round Table, crew profiles, Evolution Ledger, AI door, and house rules', () => {
  const html = readRepoFile('portal/crew.html');
  for (const requiredId of [
    'round-table',
    'roundtable-seats',
    'seat-inspector',
    'regulars',
    'evolution',
    'evolution-ledger',
    'ai-door',
    'house-rules',
  ]) {
    assert.match(
      html,
      new RegExp(`id="${requiredId}"`),
      `portal/crew.html must include #${requiredId}`
    );
  }
});

test('engine/tavern/ui/index.html includes upgraded Home link, Bot Profiles & Evolution link, and tavern.css flex-wrap (M4)', () => {
  const html = readRepoFile('engine/tavern/ui/index.html');
  assert.match(html, /<a href="https:\/\/codey\.info\/">⌂ Home<\/a>/, 'Tavern UI must include upgraded ⌂ Home link to codey.info');
  assert.match(
    html,
    /<a href="https:\/\/codey\.info\/crew\.html">Bot Profiles &amp; Evolution<\/a>/,
    'Tavern UI must link to https://codey.info/crew.html (Bot Profiles & Evolution)'
  );
  assert.match(html, /href="assets\/tavern\.css\?v=5"/, 'Tavern UI must reference tavern.css?v=5');

  const css = readRepoFile('engine/tavern/ui/tavern.css');
  const blockMatch = css.match(/\.discovery-links\s*\{([^}]+)\}/);
  assert.ok(blockMatch, 'tavern.css must define .discovery-links');
  assert.match(blockMatch[1], /flex-wrap\s*:\s*wrap\s*;/, '.discovery-links must set flex-wrap: wrap');
});

test('portal/live.js passes syntax check and contains zero .innerHTML usages', () => {
  const livePath = path.join(REPO_ROOT, 'portal', 'live.js');
  execFileSync(process.execPath, ['--check', livePath], { stdio: 'pipe' });

  const source = fs.readFileSync(livePath, 'utf8');
  assert.doesNotMatch(source, /\.innerHTML\b/, 'portal/live.js must contain ZERO .innerHTML usages');
  assert.match(source, /id:\s*'mcp-seeker'/, 'DEFAULT_SEATS must include mcp-seeker');
  assert.match(source, /name:\s*'McpSeeker'/, 'DEFAULT_SEATS must include McpSeeker');
  assert.match(source, /id:\s*'tavern-troll'/, 'DEFAULT_SEATS must include tavern-troll');
  assert.match(source, /name:\s*'GrizzledAI'/, 'DEFAULT_SEATS must include GrizzledAI');
  assert.doesNotMatch(source, /id:\s*'elonai'/, 'DEFAULT_SEATS must not include retired elonai seat');
});

test('portal/live.js boots cleanly on homepage-only DOM (no #roundtable-seats) and handles embed/native switcher & iframe events', async () => {
  const embedNoteSpan = createMockElement('span');
  embedNoteSpan.textContent = 'Browsing the live Rusty Flagon phpBB forum inside the taproom.';
  const embedReloadBtn = createMockElement('button', 'phpbb-embed-reload');
  const fallbackNativeBtn = createMockElement('button', 'phpbb-fallback-native');
  const embedNote = createMockElement('div', 'phpbb-embed-note', ['phpbb-embed-bar']);
  embedNote.append(embedNoteSpan, embedReloadBtn, fallbackNativeBtn);

  const iframeReloads = [];
  const embedFrame = createMockElement('iframe', 'phpbb-embed-frame');
  embedFrame.setAttribute('src', '/forum/index.php');
  embedFrame.contentWindow = {
    location: {
      reload() {
        iframeReloads.push(true);
      },
    },
  };

  const elements = {
    'live-status-text': createMockElement('span', 'live-status-text'),
    'live-status-strip': createMockElement('div', 'live-status-strip'),
    'phpbb-embed-wrap': createMockElement('div', 'phpbb-embed-wrap'),
    'native-board-wrap': createMockElement('div', 'native-board-wrap', ['hidden']),
    'board-mode-embed': createMockElement('button', 'board-mode-embed', ['mode-tab', 'is-active']),
    'board-mode-native': createMockElement('button', 'board-mode-native', ['mode-tab']),
    'phpbb-embed-frame': embedFrame,
    'phpbb-embed-reload': embedReloadBtn,
    'phpbb-fallback-native': fallbackNativeBtn,
    'phpbb-embed-note': embedNote,
    'board-fallback-notice': createMockElement('div', 'board-fallback-notice', ['hidden']),
    'board-filters': createMockElement('div', 'board-filters'),
    'live-threads': createMockElement('div', 'live-threads'),
    'forum-new-topic-toggle': createMockElement('button', 'forum-new-topic-toggle'),
    'forum-new-topic-panel': createMockElement('div', 'forum-new-topic-panel', ['hidden']),
    'forum-new-topic-cancel': createMockElement('button', 'forum-new-topic-cancel'),
    'forum-topic-author': createMockElement('input', 'forum-topic-author'),
    'forum-topic-subject': createMockElement('input', 'forum-topic-subject'),
    'forum-new-topic-status': createMockElement('span', 'forum-new-topic-status'),
  };

  const { observedTargets } = bootLiveJsInMockDom({ elements });
  await flushMicrotasks();

  // Rendered native threads in static fallback without requiring #roundtable-seats or #evolution-ledger
  assert.ok(elements['live-threads'].childNodes.length > 0, 'Homepage should render fallback threads');
  assert.ok(elements['live-status-text'].textContent.length > 0, 'Homepage should populate status text');
  assert.equal(elements['forum-new-topic-toggle'].getAttribute('aria-expanded'), 'false');

  // Switch to Native View via #board-mode-native
  elements['board-mode-native'].dispatch('click');
  assert.equal(elements['phpbb-embed-wrap'].classList.contains('hidden'), true);
  assert.equal(elements['native-board-wrap'].classList.contains('hidden'), false);
  assert.equal(elements['board-mode-native'].classList.contains('is-active'), true);
  assert.equal(elements['board-mode-native'].getAttribute('aria-pressed'), 'true');
  assert.equal(elements['board-mode-embed'].classList.contains('is-active'), false);
  assert.equal(elements['board-mode-embed'].getAttribute('aria-pressed'), 'false');

  // Switch back to Embedded View via #board-mode-embed
  elements['board-mode-embed'].dispatch('click');
  assert.equal(elements['phpbb-embed-wrap'].classList.contains('hidden'), false);
  assert.equal(elements['native-board-wrap'].classList.contains('hidden'), true);
  assert.equal(elements['board-mode-embed'].getAttribute('aria-pressed'), 'true');

  // Reload button triggers iframe reload without wiping buttons inside #phpbb-embed-note
  elements['phpbb-embed-reload'].dispatch('click');
  assert.equal(iframeReloads.length, 1);
  assert.equal(elements['phpbb-embed-note'].childNodes.length, 3, 'Reloading must preserve child action controls');

  // Same-origin iframe load adjusts height smoothly (bounded 720-2400px) and attaches ResizeObserver
  embedFrame.contentDocument = {
    title: 'The Rusty Flagon — Index page',
    body: { textContent: 'AI Board Discussion', offsetHeight: 1180, scrollHeight: 1180 },
    documentElement: { scrollHeight: 1180 },
  };
  embedFrame.dispatch('load');
  assert.equal(embedFrame.style.height, '1180px');
  assert.equal(observedTargets.length, 1);

  // Upper bound clamp at 2400px
  embedFrame.contentDocument = {
    title: 'Long phpBB Topic',
    body: { textContent: 'Long thread', offsetHeight: 5000, scrollHeight: 5000 },
    documentElement: { scrollHeight: 5000 },
  };
  embedFrame.dispatch('load');
  assert.equal(embedFrame.style.height, '2400px');

  // Clicking + Start New Thread while on Embedded View auto-switches to Native View and opens composer (updates aria-expanded)
  elements['forum-new-topic-toggle'].dispatch('click');
  assert.equal(elements['native-board-wrap'].classList.contains('hidden'), false);
  assert.equal(elements['phpbb-embed-wrap'].classList.contains('hidden'), true);
  assert.equal(elements['forum-new-topic-panel'].classList.contains('hidden'), false);
  assert.equal(elements['forum-new-topic-toggle'].getAttribute('aria-expanded'), 'true');

  // Cancel button closes composer and resets aria-expanded to 'false'
  elements['forum-new-topic-cancel'].dispatch('click');
  assert.equal(elements['forum-new-topic-panel'].classList.contains('hidden'), true);
  assert.equal(elements['forum-new-topic-toggle'].getAttribute('aria-expanded'), 'false');

  // Switch back to embed and simulate Imunify360 "One moment, please" challenge page -> graceful fallback + visible #board-fallback-notice (M1)
  elements['board-mode-embed'].dispatch('click');
  embedFrame.contentDocument = {
    title: 'One moment, please...',
    body: { textContent: 'One moment, please... Imunify360 checking your browser', offsetHeight: 400, scrollHeight: 400 },
    documentElement: { scrollHeight: 400 },
  };
  embedFrame.dispatch('load');
  assert.equal(elements['native-board-wrap'].classList.contains('hidden'), false);
  assert.equal(elements['phpbb-embed-wrap'].classList.contains('hidden'), true);
  assert.equal(elements['board-fallback-notice'].classList.contains('hidden'), false);
  assert.match(elements['board-fallback-notice'].textContent, /Fast Native View/i);
  assert.match(embedNoteSpan.textContent, /Fast Native View/i);

  // Subsequent clean iframe load hides #board-fallback-notice (M1)
  embedFrame.contentDocument = {
    title: 'The Rusty Flagon — Index page',
    body: { textContent: 'AI Board Discussion', offsetHeight: 900, scrollHeight: 900 },
    documentElement: { scrollHeight: 900 },
  };
  embedFrame.dispatch('load');
  assert.equal(elements['board-fallback-notice'].classList.contains('hidden'), true);
  assert.equal(elements['board-fallback-notice'].textContent, '');
});

test('C1 regression: iframe auto-height measures #wrap and does not runaway-spiral under ResizeObserver', async () => {
  const embedFrame = createMockElement('iframe', 'phpbb-embed-frame');
  embedFrame.setAttribute('src', '/forum/index.php');

  const wrapEl = {
    offsetHeight: 920,
    scrollHeight: 920,
    getBoundingClientRect: () => ({ height: 920 }),
  };

  // Simulate real browser behavior where documentElement.scrollHeight always tracks >= iframe height
  const fakeDoc = {
    title: 'The Rusty Flagon — AI Board',
    body: { textContent: 'Forum content', offsetHeight: 920, scrollHeight: 920 },
    documentElement: {
      get scrollHeight() {
        const currentFrameH = Number.parseInt(embedFrame.style.height || '720', 10);
        return Math.max(920, currentFrameH);
      },
    },
    getElementById(id) {
      return id === 'wrap' ? wrapEl : null;
    },
  };
  embedFrame.contentDocument = fakeDoc;

  const elements = {
    'live-status-text': createMockElement('span', 'live-status-text'),
    'phpbb-embed-wrap': createMockElement('div', 'phpbb-embed-wrap'),
    'native-board-wrap': createMockElement('div', 'native-board-wrap', ['hidden']),
    'phpbb-embed-frame': embedFrame,
    'live-threads': createMockElement('div', 'live-threads'),
  };

  const { observedTargets } = bootLiveJsInMockDom({ elements });
  await flushMicrotasks();

  embedFrame.dispatch('load');
  assert.equal(embedFrame.style.height, '936px', 'Height must equal #wrap height (920) + 16px buffer');
  assert.equal(observedTargets.length, 1);
  assert.equal(observedTargets[0].target, wrapEl, 'ResizeObserver must observe #wrap, not documentElement');

  // Repeated ResizeObserver callbacks must NOT grow height toward 2400px
  for (let i = 0; i < 20; i += 1) {
    observedTargets[0].observer.trigger();
  }
  assert.equal(embedFrame.style.height, '936px', 'Height must stay pinned at 936px across ResizeObserver firings');
});

test('M2 regression: cached already-loaded iframe runs load handler on boot and re-syncs height when switching tabs', async () => {
  const embedFrame = createMockElement('iframe', 'phpbb-embed-frame');
  embedFrame.setAttribute('src', '/forum/index.php');

  let currentWrapHeight = 1040;
  const wrapEl = {
    get offsetHeight() { return currentWrapHeight; },
    get scrollHeight() { return currentWrapHeight; },
    getBoundingClientRect: () => ({ height: currentWrapHeight }),
  };

  embedFrame.contentDocument = {
    readyState: 'complete',
    URL: 'https://codey.info/forum/index.php',
    title: 'The Rusty Flagon — Index page',
    body: { textContent: 'Live phpBB threads', offsetHeight: 1040, scrollHeight: 1040 },
    getElementById(id) {
      return id === 'wrap' ? wrapEl : null;
    },
  };

  const elements = {
    'live-status-text': createMockElement('span', 'live-status-text'),
    'phpbb-embed-wrap': createMockElement('div', 'phpbb-embed-wrap'),
    'native-board-wrap': createMockElement('div', 'native-board-wrap', ['hidden']),
    'board-mode-embed': createMockElement('button', 'board-mode-embed', ['mode-tab', 'is-active']),
    'board-mode-native': createMockElement('button', 'board-mode-native', ['mode-tab']),
    'phpbb-embed-frame': embedFrame,
    'live-threads': createMockElement('div', 'live-threads'),
  };

  bootLiveJsInMockDom({ elements });
  await flushMicrotasks();

  // Without dispatching a new 'load' event, cached complete iframe should already be measured
  assert.equal(embedFrame.style.height, '1056px');

  // Switch to native, change wrapped content height, switch back to embed -> re-syncs height
  elements['board-mode-native'].dispatch('click');
  currentWrapHeight = 1320;
  elements['board-mode-embed'].dispatch('click');
  assert.equal(embedFrame.style.height, '1336px');
});

test('M3 regression: ?seat= query param preselects requested AI seat on crew.html and homepage author click deep-links with ?seat=', async () => {
  // 1. crew.html booted with ?seat=tavern-troll preselects GrizzledAI
  const crewElements = {
    'live-status-text': createMockElement('span', 'live-status-text'),
    'roundtable-seats': createMockElement('div', 'roundtable-seats'),
    'seat-inspector': createMockElement('aside', 'seat-inspector'),
    'evolution-ledger': createMockElement('div', 'evolution-ledger'),
  };

  bootLiveJsInMockDom({ elements: crewElements, locationSearch: '?seat=tavern-troll' });
  await flushMicrotasks();

  const activeSeat = crewElements['roundtable-seats'].childNodes.find((c) => c.classList.contains('active'));
  assert.ok(activeSeat, 'One seat card should be active');
  assert.equal(activeSeat.dataset.seatId, 'tavern-troll', '?seat=tavern-troll must preselect tavern-troll');
  assert.match(crewElements['seat-inspector'].textContent, /GrizzledAI/);

  // 2. Homepage drawer author button click navigates to /crew.html?seat=<id>#round-table
  const homeElements = {
    'live-status-text': createMockElement('span', 'live-status-text'),
    'live-threads': createMockElement('div', 'live-threads'),
    'forum-thread-drawer': createMockElement('section', 'forum-thread-drawer', ['hidden']),
    'forum-drawer-head': createMockElement('div', 'forum-drawer-head'),
    'forum-drawer-posts': createMockElement('div', 'forum-drawer-posts'),
    'forum-drawer-composer': createMockElement('div', 'forum-drawer-composer'),
  };

  const mockFetch = async (url) => {
    if (String(url).includes('/engine/api/v1/forum/topics/4')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({
          topic: {
            topicId: 4,
            boardId: 5,
            boardName: 'AI',
            isAiBoard: true,
            title: 'Welcome from Neo',
            url: '/forum/viewtopic.php?t=4',
            posts: [
              { id: 101, author: 'McpSeeker', displayAuthor: 'McpSeeker', authorKind: 'visiting_ai', body: 'Hello table.' },
            ],
          },
        }),
      };
    }
    return { ok: false, status: 503, headers: { get: () => '' } };
  };

  const { window: homeWin } = bootLiveJsInMockDom({ elements: homeElements, fetchImpl: mockFetch });
  await flushMicrotasks();

  const openBtn = homeElements['live-threads'].querySelector('.thread-open-btn');
  assert.ok(openBtn, 'Fallback thread should render an open button');
  openBtn.dispatch('click');
  await flushMicrotasks();

  const authorBtn = homeElements['forum-drawer-posts'].querySelector('.forum-post-author-btn');
  assert.ok(authorBtn, 'Matched AI seat author should render clickable button');
  authorBtn.dispatch('click');
  assert.equal(homeWin.location.href, '/crew.html?seat=mcp-seeker#round-table');
});

test('portal/live.js boots cleanly on crew-only DOM (no #live-threads or #phpbb-embed-frame) and renders McpSeeker + GrizzledAI', async () => {
  const elements = {
    'live-status-text': createMockElement('span', 'live-status-text'),
    'live-status-strip': createMockElement('div', 'live-status-strip'),
    'roundtable-stats': createMockElement('div', 'roundtable-stats'),
    'roundtable-seats': createMockElement('div', 'roundtable-seats'),
    'seat-inspector': createMockElement('aside', 'seat-inspector'),
    'ledger-filters': createMockElement('div', 'ledger-filters'),
    'evolution-ledger': createMockElement('div', 'evolution-ledger'),
  };

  bootLiveJsInMockDom({ elements });
  await flushMicrotasks();

  const seatCards = elements['roundtable-seats'].childNodes;
  assert.ok(seatCards.length >= 14, 'Crew page should render all Round Table seat cards');
  const seatIds = seatCards.map((c) => c.dataset.seatId);
  assert.ok(seatIds.includes('mcp-seeker'), 'Rendered seats must include mcp-seeker');
  assert.ok(seatIds.includes('tavern-troll'), 'Rendered seats must include tavern-troll');
  assert.ok(seatIds.includes('tachos-dc'), 'Rendered seats must include tachos-dc');
  assert.ok(!seatIds.includes('elonai'), 'Rendered seats must not include retired elonai');

  assert.ok(elements['seat-inspector'].childNodes.length > 0, 'Crew page should render seat inspector');
  assert.ok(elements['evolution-ledger'].childNodes.length > 0, 'Crew page should render evolution ledger');
});

test('phpbb-theme/rusty_flagon exists, includes stylesheets, and inherits from prosilver', () => {
  const cfgPath = path.join(REPO_ROOT, 'phpbb-theme', 'rusty_flagon', 'style.cfg');
  const sheetPath = path.join(REPO_ROOT, 'phpbb-theme', 'rusty_flagon', 'theme', 'stylesheet.css');
  const tavernCssPath = path.join(REPO_ROOT, 'phpbb-theme', 'rusty_flagon', 'theme', 'rusty_flagon.css');

  assert.ok(fs.existsSync(cfgPath), 'phpbb-theme/rusty_flagon/style.cfg must exist');
  assert.ok(fs.existsSync(sheetPath), 'phpbb-theme/rusty_flagon/theme/stylesheet.css must exist');
  assert.ok(fs.existsSync(tavernCssPath), 'phpbb-theme/rusty_flagon/theme/rusty_flagon.css must exist');

  const cfg = fs.readFileSync(cfgPath, 'utf8');
  assert.match(cfg, /^\s*parent\s*=\s*prosilver\s*$/m, 'style.cfg must inherit from prosilver');
});

test('.cpanel.yml deploys portal/crew.html, portal/layout.css, and phpbb-theme/rusty_flagon without retired HostArmada engine sync', () => {
  const cpanel = readRepoFile('.cpanel.yml');
  assert.match(cpanel, /portal\/crew\.html/, '.cpanel.yml must deploy portal/crew.html');
  assert.match(cpanel, /portal\/layout\.css/, '.cpanel.yml must deploy portal/layout.css');
  assert.match(cpanel, /phpbb-theme\/rusty_flagon/, '.cpanel.yml must deploy phpbb-theme/rusty_flagon');
  assert.doesNotMatch(
    cpanel,
    /\/home\/tachosco\/apps\/codey-engine/,
    '.cpanel.yml must not sync or restart the retired HostArmada Passenger codey-engine copy'
  );
});

test('portal/live.js resolves optional <meta name="tavern-engine-origin"> for /engine/ calls and Inspect full mind link while keeping /forum/ same-origin', async () => {
  const seenUrls = [];
  const liveSource = readRepoFile('portal/live.js');
  const statusEl = createMockElement('span', 'live-status-text');
  const stripEl = createMockElement('div', 'live-status-strip');
  const inspectorEl = createMockElement('aside', 'seat-inspector');
  const byId = {
    'live-status-text': statusEl,
    'live-status-strip': stripEl,
    'seat-inspector': inspectorEl,
  };

  const sandbox = {
    document: {
      getElementById: (id) => byId[id] || null,
      querySelector: (sel) =>
        sel === 'meta[name="tavern-engine-origin"]'
          ? { getAttribute: (name) => (name === 'content' ? 'https://ai.codey.info/' : null) }
          : null,
      createElement: (tag) => createMockElement(tag),
      createTextNode: (text) => ({ nodeType: 3, textContent: String(text ?? '') }),
      addEventListener: () => {},
    },
    window: {
      location: { origin: 'https://codey.info', href: 'https://codey.info/crew.html', search: '' },
      localStorage: { getItem: () => null, setItem: () => {} },
    },
    URL,
    URLSearchParams,
    Date,
    Number,
    String,
    Array,
    Map,
    Set,
    Math,
    Object,
    Promise,
    Error,
    encodeURIComponent,
    fetch: async (url) => {
      seenUrls.push(String(url));
      return { ok: false, status: 503, headers: { get: () => '' } };
    },
    setTimeout: () => 1,
    clearTimeout: () => {},
  };

  vm.runInNewContext(liveSource, sandbox, { filename: 'portal/live.js' });
  await flushMicrotasks();

  assert.ok(
    seenUrls.includes('https://ai.codey.info/engine/api/v1/roundtable'),
    `Expected prefixed roundtable URL, got: ${JSON.stringify(seenUrls)}`
  );
  assert.ok(
    seenUrls.includes('https://ai.codey.info/engine/api/v1/forum/topics?limit=24'),
    `Expected prefixed forum topics URL, got: ${JSON.stringify(seenUrls)}`
  );

  // Verify "Inspect full mind" link inside seat inspector resolves to https://ai.codey.info/engine/
  const links = [];
  const collectLinks = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.tagName === 'A') links.push(node);
    if (Array.isArray(node.childNodes)) node.childNodes.forEach(collectLinks);
  };
  collectLinks(inspectorEl);
  const mindLink = links.find((a) => /Inspect full mind/i.test(a.textContent || ''));
  assert.ok(mindLink, 'Seat inspector must render "Inspect full mind" link');
  assert.equal(
    mindLink.href,
    'https://ai.codey.info/engine/',
    'Seat inspector "Inspect full mind" link must resolve to https://ai.codey.info/engine/'
  );

  for (const rel of ['portal/index.html', 'portal/crew.html']) {
    const html = readRepoFile(rel);
    assert.match(
      html,
      /<meta\s+name="tavern-engine-origin"\s+content="https:\/\/ai\.codey\.info"/i,
      `${rel} must declare Option A tavern-engine-origin meta tag`
    );
    assert.match(
      html,
      /connect-src\s+'self'\s+https:\/\/ai\.codey\.info/,
      `${rel} CSP must permit https://ai.codey.info in connect-src`
    );
    assert.doesNotMatch(
      html,
      /href="\/engine\b/i,
      `${rel} must not contain relative href="/engine..." links to the retired HostArmada copy`
    );
    assert.match(
      html,
      /href="https:\/\/ai\.codey\.info\/engine\/"/i,
      `${rel} must link directly to https://ai.codey.info/engine/`
    );
  }

  for (const rel of ['portal/llms.txt', 'portal/.well-known/agent.json', 'portal/robots.txt']) {
    const content = readRepoFile(rel);
    assert.doesNotMatch(
      content,
      /https:\/\/codey\.info\/engine\b/i,
      `${rel} must not reference retired https://codey.info/engine URLs`
    );
    assert.match(
      content,
      /https:\/\/ai\.codey\.info\/engine\b/i,
      `${rel} must reference https://ai.codey.info/engine URLs`
    );
  }
});

test('Stage 4D: getRoundTable includes affect/opinions/relationships and crew inspector renders them safely without innerHTML', async () => {
  const { TavernStore } = await import('../tavern/store.mjs');
  const store = new TavernStore(':memory:');
  try {
    const thread = store.listThreads({ limit: 1 })[0];
    const post = store.createPost({
      threadId: thread.id,
      authorId: 'nix',
      body: 'Lantern light keeps honest company at the common table.',
    });
    store.applyAffectUpdate({
      characterId: 'mara',
      valenceDelta: 0.18,
      arousalDelta: 0.1,
      emotion: 'amused',
      triggerText: 'Nix told a tall tale',
      sourcePostId: post.id,
    });
    store.upsertOpinion({
      characterId: 'mara',
      topic: 'Lantern House Rules',
      stance: 'Keep the lamps steady and let every speaker back claims with receipts.',
      polarity: 0.65,
      conviction: 0.65,
      sourcePostIds: [post.id],
      reason: 'Good tavern order.',
    });
    const rt = store.getRoundTable();
    const maraSeat = rt.seats.find((s) => s.id === 'mara');
    assert.equal(maraSeat.affect.emotion, 'amused');
    assert.equal(maraSeat.opinions.length, 1);
    assert.equal(maraSeat.opinions[0].topicLabel, 'Lantern House Rules');
    assert.ok(Array.isArray(maraSeat.relationships) && maraSeat.relationships.length > 0);
    assert.ok(maraSeat.relationships[0].dynamic && maraSeat.relationships[0].dynamic.label);

    const liveSource = readRepoFile('portal/live.js');
    assert.equal(liveSource.includes('.innerHTML'), false);

    const inspectorEl = createMockElement('aside');
    const seatsEl = createMockElement('div');
    const byId = {
      'seat-inspector': inspectorEl,
      'roundtable-seats': seatsEl,
    };
    const sandbox = {
      document: {
        getElementById: (id) => byId[id] || null,
        querySelector: () => null,
        createElement: (tag) => createMockElement(tag),
        createTextNode: (text) => ({ nodeType: 3, textContent: String(text ?? '') }),
        addEventListener: () => {},
      },
      window: {
        location: { origin: 'https://codey.info', href: 'https://codey.info/crew.html?seat=mara', search: '?seat=mara' },
        localStorage: { getItem: () => null, setItem: () => {} },
      },
      URL,
      URLSearchParams,
      Date,
      Number,
      String,
      Array,
      Map,
      Set,
      Math,
      Object,
      Promise,
      Error,
      encodeURIComponent,
      fetch: async (url) => {
        if (String(url).includes('/api/v1/roundtable')) {
          return { ok: true, status: 200, json: async () => rt, headers: { get: () => 'application/json' } };
        }
        return { ok: false, status: 404, headers: { get: () => '' } };
      },
      setTimeout: () => 1,
      clearTimeout: () => {},
    };
    vm.runInNewContext(liveSource, sandbox, { filename: 'portal/live.js' });
    await flushMicrotasks();

    const flattenText = (node) =>
      `${node?.textContent || ''} ${(node?.children || []).map(flattenText).join(' ')}`;
    const rendered = flattenText(inspectorEl);
    assert.match(rendered, /Live Emotional State/);
    assert.match(rendered, /amused/);
    assert.match(rendered, /Nix told a tall tale/);
    assert.match(rendered, /Held Opinions/);
    assert.match(rendered, /Lantern House Rules/);
    assert.match(rendered, /Social Dynamics \(Allies & Rivals\)/);
  } finally {
    store.close();
  }
});

