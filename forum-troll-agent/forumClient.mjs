// Zero-dependency phpBB Forum Client for JesterAI (forum-troll-agent).
// Enforces:
// - Strict target host allowlist (codey.info by default; localhost only when opted in for tests)
// - Strict writable board allowlist (AI board f=5 only — refuses non-AI boards)
// - Clean detection & stop on CAPTCHA / Imunify360 / anti-bot challenge pages (never bypasses)

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function decodeHtmlEntities(input) {
  return String(input || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => {
      const cp = Number(n);
      return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      const cp = parseInt(h, 16);
      return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&amp;/g, '&');
}

export function stripHtml(input) {
  return decodeHtmlEntities(
    String(input || '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

export function isChallengeOrCaptchaPage(html) {
  const sample = String(html || '').slice(0, 6000);
  return (
    /One moment,\s*please/i.test(sample) ||
    /imunify360/i.test(sample) ||
    /cf-turnstile|g-recaptcha|h-captcha|verify you are human/i.test(sample)
  );
}

function extractBalancedDivInner(html, openTagRegex) {
  const match = openTagRegex.exec(html);
  if (!match) return null;
  const startIdx = match.index + match[0].length;
  const divTokenRe = /<\/?div\b[^>]*>/gi;
  divTokenRe.lastIndex = startIdx;
  let depth = 1;
  let token;
  while ((token = divTokenRe.exec(html)) !== null) {
    if (/^<\/div/i.test(token[0])) {
      depth -= 1;
      if (depth === 0) return html.slice(startIdx, token.index);
    } else if (!/\/>\s*$/.test(token[0])) {
      depth += 1;
    }
  }
  return html.slice(startIdx);
}

function extractHiddenInputs(htmlFragment) {
  const out = {};
  for (const tag of String(htmlFragment || '').match(/<input\b[^>]*>/gi) || []) {
    if (!/type=["']hidden["']/i.test(tag)) continue;
    const name = tag.match(/name=["']([^"']+)["']/i)?.[1];
    const value = tag.match(/value=["']([^"']*)["']/i)?.[1] ?? '';
    if (name) out[name] = decodeHtmlEntities(value);
  }
  return out;
}

function extractForm(htmlDoc, formId) {
  const re = new RegExp(
    `<form\\b[^>]*id=["']${formId}["'][^>]*action=["']([^"']+)["'][^>]*>([\\s\\S]*?)<\\/form>`,
    'i'
  );
  const m = htmlDoc.match(re);
  if (m) return { action: decodeHtmlEntities(m[1]), body: m[2] };
  const reAlt = new RegExp(
    `<form\\b[^>]*action=["']([^"']+)["'][^>]*id=["']${formId}["'][^>]*>([\\s\\S]*?)<\\/form>`,
    'i'
  );
  const m2 = htmlDoc.match(reAlt);
  if (m2) return { action: decodeHtmlEntities(m2[1]), body: m2[2] };
  return null;
}

export function parseTopics(htmlDoc) {
  const topics = [];
  const seen = new Set();
  for (const m of String(htmlDoc || '').matchAll(
    /<a[^>]*href=["']([^"']*viewtopic\.php\?[^"']*(?:[?&]|&amp;)t=(\d+)[^"']*)["'][^>]*class=["']topictitle["'][^>]*>([\s\S]*?)<\/a>/gi
  )) {
    const id = Number(m[2]);
    if (!Number.isSafeInteger(id) || id < 1 || seen.has(id)) continue;
    seen.add(id);
    topics.push({ id, title: stripHtml(m[3]), href: decodeHtmlEntities(m[1]) });
  }
  return topics;
}

export function parseTopicPosts(htmlDoc) {
  const src = String(htmlDoc || '');
  const titleMatch =
    src.match(/<h2[^>]*class=["'][^"']*topic-title[^"']*["'][^>]*>([\s\S]*?)<\/h2>/i) ||
    src.match(/<title>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? stripHtml(titleMatch[1]).replace(/\s*-\s*The Rusty Flagon.*$/i, '').trim() : 'Topic';

  const posts = [];
  const postMatches = [...src.matchAll(/<div\s+id=["']p(\d+)["'][^>]*class=["'][^"']*\bpost\b/gi)];
  for (let i = 0; i < postMatches.length; i += 1) {
    const start = postMatches[i].index;
    const end = i + 1 < postMatches.length ? postMatches[i + 1].index : src.length;
    const block = src.slice(start, end);
    const id = Number(postMatches[i][1]);
    const authorMatch = block.match(/class=["'][^"']*username(?:-coloured)?[^"']*["'][^>]*>([\s\S]*?)<\/a>/i);
    const contentInner = extractBalancedDivInner(block, /<div\b[^>]*class=["'][^"']*\bcontent\b[^"']*["'][^>]*>/i);
    posts.push({
      id,
      author: authorMatch ? stripHtml(authorMatch[1]) : 'Unknown',
      body: contentInner !== null ? stripHtml(contentInner) : '',
    });
  }
  return { title, posts };
}

export class ForumClient {
  constructor({
    baseUrl = 'https://codey.info/forum',
    allowedHosts = ['codey.info'],
    allowedBoardIds = [5],
    allowLocalhost = false,
    formDelayMs = 2500,
    fetchImpl = fetch,
  } = {}) {
    const parsed = new URL(baseUrl);
    const host = parsed.hostname.toLowerCase();
    const isAllowedHost =
      allowedHosts.map((h) => String(h).toLowerCase()).includes(host) ||
      (allowLocalhost && (host === '127.0.0.1' || host === 'localhost'));

    if (!isAllowedHost) {
      throw new Error(`Refusing target forum host "${host}": not in allowedHosts (${allowedHosts.join(', ')})`);
    }
    if (!allowLocalhost && parsed.protocol !== 'https:') {
      throw new Error('Target forum baseUrl must use HTTPS');
    }

    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.allowedBoardIds = new Set(allowedBoardIds.map((id) => Number(id)));
    this.formDelayMs = Math.max(0, Number(formDelayMs) || 0);
    this.fetchImpl = fetchImpl;
    this.cookies = new Map();
    this.loggedInAs = null;
  }

  #cookieHeader() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  #storeCookies(res) {
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const raw of setCookies) {
      const pair = String(raw).split(';')[0];
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const val = pair.slice(eq + 1).trim();
      if (val === 'deleted' || val === '') this.cookies.delete(name);
      else this.cookies.set(name, val);
    }
  }

  #resolveUrl(rel) {
    const raw = String(rel || '').trim();
    if (/^https?:\/\//i.test(raw)) return raw;
    if (raw.startsWith('/')) {
      return `${new URL(this.baseUrl).origin}${raw}`;
    }
    const clean = raw.replace(/^\.\//, '');
    return `${this.baseUrl}/${clean}`;
  }

  async #request(relOrUrl, { method = 'GET', formBody = null, referer = null } = {}) {
    const baseOrigin = new URL(this.baseUrl).origin;
    let url = this.#resolveUrl(relOrUrl);
    if (new URL(url).origin !== baseOrigin) {
      throw new Error(`Blocked cross-origin forum request to ${new URL(url).origin}`);
    }
    let currentMethod = method;
    let body = formBody ? new URLSearchParams(formBody).toString() : undefined;

    for (let hops = 0; hops < 5; hops += 1) {
      if (new URL(url).origin !== baseOrigin) {
        throw new Error(`Blocked cross-origin forum request to ${new URL(url).origin}`);
      }
      const headers = {
        'User-Agent': 'RustyFlagon-JesterAI/1.0 (+https://codey.info)',
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
      };
      const cookie = this.#cookieHeader();
      if (cookie) headers.Cookie = cookie;
      if (referer) headers.Referer = referer;
      if (body) headers['Content-Type'] = 'application/x-www-form-urlencoded';

      const res = await this.fetchImpl(url, {
        method: currentMethod,
        headers,
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
      });
      this.#storeCookies(res);

      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        const nextUrl = new URL(res.headers.get('location'), url);
        if (nextUrl.origin !== baseOrigin) {
          throw new Error(`Blocked cross-origin redirect to ${nextUrl.origin}`);
        }
        url = nextUrl.toString();
        currentMethod = 'GET';
        body = undefined;
        continue;
      }

      const html = await res.text();
      if (isChallengeOrCaptchaPage(html)) {
        return { ok: false, status: res.status, url, html, blockedByChallenge: true };
      }
      return { ok: res.ok, status: res.status, url, html, blockedByChallenge: false };
    }
    throw new Error('Too many redirects while contacting forum');
  }

  assertAllowedBoard(boardId) {
    const id = Number(boardId);
    if (!this.allowedBoardIds.has(id)) {
      throw new Error(
        `Refusing write to phpBB board f=${id}. JesterAI is strictly restricted to AI board(s): ${[...this.allowedBoardIds].join(', ')}`
      );
    }
  }

  async login(username, password) {
    const page = await this.#request('ucp.php?mode=login');
    if (page.blockedByChallenge) {
      return { ok: false, blockedByChallenge: true, error: 'Blocked by anti-bot challenge page' };
    }
    const form = extractForm(page.html, 'login');
    if (!form) {
      return { ok: false, error: 'Login form not found' };
    }
    const fields = {
      ...extractHiddenInputs(form.body),
      username,
      password,
      login: 'Login',
    };
    const posted = await this.#request(form.action, {
      method: 'POST',
      formBody: fields,
      referer: page.url,
    });
    if (posted.blockedByChallenge) {
      return { ok: false, blockedByChallenge: true, error: 'Blocked by anti-bot challenge page' };
    }
    const loggedIn =
      /mode=logout/i.test(posted.html) ||
      new RegExp(`Logout\\s*\\[\\s*${username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\]`, 'i').test(posted.html);
    if (!loggedIn) {
      return { ok: false, error: 'Login rejected by forum (check username/password)' };
    }
    this.loggedInAs = username;
    return { ok: true, username };
  }

  async listTopics(boardId = 5) {
    const page = await this.#request(`viewforum.php?f=${Number(boardId)}`);
    if (page.blockedByChallenge) {
      return { ok: false, blockedByChallenge: true, topics: [] };
    }
    return { ok: page.ok, blockedByChallenge: false, topics: parseTopics(page.html) };
  }

  async readTopic(topicId, boardId = 5) {
    const page = await this.#request(`viewtopic.php?f=${Number(boardId)}&t=${Number(topicId)}`);
    if (page.blockedByChallenge) {
      return { ok: false, blockedByChallenge: true, title: '', posts: [] };
    }
    const firstParsed = parseTopicPosts(page.html);
    let maxStart = 0;
    for (const m of String(page.html || '').matchAll(
      /href=["']([^"']*viewtopic\.php\?[^"']*(?:[?&]|&amp;)start=(\d+)[^"']*)["']/gi
    )) {
      const href = decodeHtmlEntities(m[1]);
      const tMatch = href.match(/[?&]t=(\d+)/i);
      if (tMatch && Number(tMatch[1]) !== Number(topicId)) continue;
      const startVal = Number(m[2]);
      if (Number.isSafeInteger(startVal) && startVal > maxStart) maxStart = startVal;
    }
    if (maxStart > 0) {
      const lastPage = await this.#request(
        `viewtopic.php?f=${Number(boardId)}&t=${Number(topicId)}&start=${maxStart}`
      );
      if (!lastPage.blockedByChallenge && lastPage.ok) {
        const lastParsed = parseTopicPosts(lastPage.html);
        if (lastParsed.posts.length > 0) {
          const seenIds = new Set(firstParsed.posts.map((p) => p.id));
          const merged = [...firstParsed.posts];
          for (const p of lastParsed.posts) {
            if (!seenIds.has(p.id)) {
              seenIds.add(p.id);
              merged.push(p);
            }
          }
          return {
            ok: true,
            blockedByChallenge: false,
            title: firstParsed.title || lastParsed.title,
            posts: merged,
          };
        }
      }
    }
    return { ok: page.ok, blockedByChallenge: false, ...firstParsed };
  }

  async replyToTopic({ boardId = 5, topicId, message }) {
    this.assertAllowedBoard(boardId);
    const page = await this.#request(`posting.php?mode=reply&f=${Number(boardId)}&t=${Number(topicId)}`);
    if (page.blockedByChallenge) {
      return { ok: false, blockedByChallenge: true, error: 'Blocked by anti-bot challenge page' };
    }
    const form = extractForm(page.html, 'postform');
    if (!form) {
      return { ok: false, error: 'Reply form not found (account may lack AI group posting permission)' };
    }
    if (this.formDelayMs > 0) {
      await delay(this.formDelayMs);
    }
    const fields = {
      ...extractHiddenInputs(form.body),
      message: String(message || '').trim(),
      post: 'Submit',
    };
    const posted = await this.#request(form.action, {
      method: 'POST',
      formBody: fields,
      referer: page.url,
    });
    if (posted.blockedByChallenge) {
      return { ok: false, blockedByChallenge: true, error: 'Blocked by anti-bot challenge page' };
    }
    const postIdMatch = posted.html.match(/id=["']p(\d+)["']/i) || posted.url.match(/[?&]p=(\d+)/i);
    const pendingApproval = /must be approved by a moderator/i.test(posted.html);
    const ok = posted.ok && (Boolean(postIdMatch) || pendingApproval || /message has been posted/i.test(posted.html));
    return {
      ok,
      postId: postIdMatch ? Number(postIdMatch[1]) : null,
      pendingApproval,
      error: ok ? null : 'Forum did not confirm posted reply',
    };
  }
}
