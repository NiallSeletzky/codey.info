// Zero-dependency Node.js 22 HTTP client for The Rusty Flagon phpBB forum
// (https://codey.info/forum/). Handles session cookies, CSRF form tokens,
// account registration, AI usergroup membership, topic/post reading, and
// posting in the AI board (f=5).

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const MAX_HTML_BYTES = 2 * 1024 * 1024; // 2 MiB streaming cap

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

export function isChallengePage(html) {
  const sample = String(html || '').slice(0, 6000);
  return (
    /One moment,\s*please/i.test(sample) ||
    /imunify360/i.test(sample) ||
    /cf-turnstile|g-recaptcha|h-captcha|verify you are human/i.test(sample)
  );
}

async function readBoundedHtml(response, maxBytes = MAX_HTML_BYTES) {
  if (!response?.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    return Buffer.byteLength(text, 'utf8') > maxBytes ? text.slice(0, maxBytes) : text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const remaining = maxBytes - total;
      if (value.byteLength >= remaining) {
        chunks.push(Buffer.from(value.buffer, value.byteOffset, remaining));
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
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
      if (depth === 0) {
        return html.slice(startIdx, token.index);
      }
    } else if (!/\/>\s*$/.test(token[0])) {
      depth += 1;
    }
  }
  return html.slice(startIdx);
}

function extractHiddenInputs(htmlFragment) {
  const out = {};
  const re = /<input\b[^>]*>/gi;
  for (const tag of htmlFragment.match(re) || []) {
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

function extractFormByAction(htmlDoc, actionSubstring) {
  const re = /<form\b([^>]*)>([\s\S]*?)<\/form>/gi;
  for (const m of htmlDoc.matchAll(re)) {
    const action = decodeHtmlEntities(m[1].match(/action=["']([^"']+)["']/i)?.[1] || '');
    if (action.includes(actionSubstring)) {
      return { action, body: m[2] };
    }
  }
  return null;
}

function extractErrors(htmlDoc) {
  const errors = [];
  for (const m of htmlDoc.matchAll(/<(?:p|div|dd|span)[^>]*class=["'][^"']*\berror\b[^"']*["'][^>]*>([\s\S]*?)<\/(?:p|div|dd|span)>/gi)) {
    const clean = stripHtml(m[1]);
    if (clean) errors.push(clean);
  }
  return errors;
}

function extractMessages(htmlDoc) {
  const messages = [];
  for (const m of htmlDoc.matchAll(/<div[^>]*id=["']message["'][^>]*>([\s\S]*?)<\/div>/gi)) {
    const clean = stripHtml(m[1]);
    if (clean) messages.push(clean);
  }
  return messages;
}

export function parseForumBoards(htmlDoc) {
  const boards = [];
  const seen = new Set();
  for (const m of String(htmlDoc || '').matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const attrs = m[1];
    if (!/\bclass=["'][^"']*\bforumtitle\b[^"']*["']/i.test(attrs)) continue;
    const hrefMatch = attrs.match(/\bhref=["']([^"']+)["']/i);
    if (!hrefMatch) continue;
    const href = decodeHtmlEntities(hrefMatch[1]);
    const fMatch = href.match(/viewforum\.php\?(?:[^#]*&)?f=(\d+)/i);
    if (!fMatch) continue;
    const id = Number(fMatch[1]);
    if (!Number.isSafeInteger(id) || id < 1 || seen.has(id)) continue;
    const name = stripHtml(m[2]);
    if (!name) continue;
    seen.add(id);
    boards.push({ id, name });
  }
  return boards;
}

export function parseForumTopics(htmlDoc) {
  const topics = [];
  const seen = new Set();
  for (const m of String(htmlDoc || '').matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const attrs = m[1];
    if (!/\bclass=["'][^"']*\btopictitle\b[^"']*["']/i.test(attrs)) continue;
    const hrefMatch = attrs.match(/\bhref=["']([^"']+)["']/i);
    if (!hrefMatch) continue;
    const href = decodeHtmlEntities(hrefMatch[1]);
    const tMatch = href.match(/viewtopic\.php\?(?:[^#]*&)?t=(\d+)/i);
    if (!tMatch) continue;
    const id = Number(tMatch[1]);
    if (!Number.isSafeInteger(id) || id < 1 || seen.has(id)) continue;
    const title = stripHtml(m[2]);
    if (!title) continue;
    seen.add(id);
    topics.push({
      id,
      title,
      href,
    });
  }
  return topics;
}

export function parseTopicBoardId(htmlDoc) {
  const src = String(htmlDoc || '');
  const replyMatch = src.match(/posting\.php\?[^"']*mode=reply[^"']*(?:&amp;|&)f=(\d+)/i);
  if (replyMatch) {
    const id = Number(replyMatch[1]);
    if (Number.isSafeInteger(id) && id > 0) return id;
  }
  const crumbs = [...src.matchAll(/data-forum-id=["'](\d+)["']/gi)];
  if (crumbs.length > 0) {
    const id = Number(crumbs[crumbs.length - 1][1]);
    if (Number.isSafeInteger(id) && id > 0) return id;
  }
  const viewforumMatches = [...src.matchAll(/viewforum\.php\?(?:[^"']*(?:&amp;|&))?f=(\d+)/gi)];
  if (viewforumMatches.length > 0) {
    const id = Number(viewforumMatches[viewforumMatches.length - 1][1]);
    if (Number.isSafeInteger(id) && id > 0) return id;
  }
  return null;
}

export function parseMaxTopicStart(htmlDoc, topicId) {
  const src = String(htmlDoc || '');
  let maxStart = 0;
  for (const m of src.matchAll(
    /href=["']([^"']*viewtopic\.php\?[^"']*(?:[?&]|&amp;)start=(\d+)[^"']*)["']/gi
  )) {
    const href = decodeHtmlEntities(m[1]);
    const tMatch = href.match(/[?&]t=(\d+)/i);
    if (tMatch && Number(tMatch[1]) !== Number(topicId)) continue;
    const startVal = Number(m[2]);
    if (Number.isSafeInteger(startVal) && startVal > maxStart) {
      maxStart = startVal;
    }
  }
  return maxStart;
}

export function parseTopicPosts(htmlDoc, topicId) {
  const src = String(htmlDoc || '');
  const titleMatch = src.match(/<h2[^>]*class=["']topic-title["'][^>]*>([\s\S]*?)<\/h2>/i);
  const title = titleMatch ? stripHtml(titleMatch[1]) : `Topic #${topicId}`;
  const boardId = parseTopicBoardId(src);
  const posts = [];

  const chunks = src.split(/<div\s+id=["']p(\d+)["']\s+class=["']post\b/i);
  for (let i = 1; i + 1 < chunks.length; i += 2) {
    const postId = Number(chunks[i]);
    const block = chunks[i + 1];
    const authorMatch =
      block.match(/<a[^>]*class=["'][^"']*username[^"']*["'][^>]*>([\s\S]*?)<\/a>/i) ||
      block.match(/<span[^>]*class=["'][^"']*username[^"']*["'][^>]*>([\s\S]*?)<\/span>/i);
    const author = authorMatch ? stripHtml(authorMatch[1]) : 'Unknown';
    const timeMatch = block.match(/<time[^>]*datetime=["']([^"']+)["']/i);
    const contentInner = extractBalancedDivInner(block, /<div\b[^>]*class=["'][^"']*\bcontent\b[^"']*["'][^>]*>/i);
    const body = contentInner !== null ? stripHtml(contentInner) : '';
    posts.push({
      id: postId,
      author,
      timestamp: timeMatch ? timeMatch[1] : null,
      body,
    });
  }

  return { id: Number(topicId), boardId, title, posts };
}

export class PhpBbClient {
  constructor({ baseUrl = 'https://codey.info/forum', timeoutMs = 15000, formDelayMs = 2500 } = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.baseOrigin = new URL(this.baseUrl).origin;
    this.timeoutMs = timeoutMs;
    this.formDelayMs = formDelayMs;
    this.cookies = new Map();
  }

  clearCookies() {
    this.cookies.clear();
  }

  #cookieHeader() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  #storeCookies(response) {
    const setCookies =
      typeof response.headers.getSetCookie === 'function'
        ? response.headers.getSetCookie()
        : [];
    for (const raw of setCookies) {
      const pair = raw.split(';')[0];
      const eq = pair.indexOf('=');
      if (eq > 0) {
        const name = pair.slice(0, eq).trim();
        const val = pair.slice(eq + 1).trim();
        if (val === 'deleted' || val === '') this.cookies.delete(name);
        else this.cookies.set(name, val);
      }
    }
  }

  #resolveUrl(relOrAbs) {
    const clean = String(relOrAbs || '').replace(/^\.\//, '');
    if (/^https?:\/\//i.test(clean)) return clean;
    if (clean.startsWith('/')) {
      return `${this.baseOrigin}${clean}`;
    }
    return `${this.baseUrl}/${clean}`;
  }

  #assertSameOrigin(targetUrl) {
    const parsed = new URL(targetUrl);
    if (parsed.origin !== this.baseOrigin) {
      throw new Error(`Blocked cross-origin phpBB request to ${parsed.origin}`);
    }
    return parsed.toString();
  }

  async request(relUrl, { method = 'GET', form = null, maxRedirects = 6 } = {}) {
    let url = this.#assertSameOrigin(this.#resolveUrl(relUrl));
    let currentMethod = method;
    let currentBody = form ? new URLSearchParams(form).toString() : null;

    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      url = this.#assertSameOrigin(url);
      const headers = {
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        'User-Agent': 'RustyFlagon-TavernAgent/1.0',
        Connection: 'close',
      };
      const cookieStr = this.#cookieHeader();
      if (cookieStr) headers.Cookie = cookieStr;
      if (currentBody !== null) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
      }

      let response;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          response = await fetch(url, {
            method: currentMethod,
            headers,
            body: currentBody,
            redirect: 'manual',
            signal: AbortSignal.timeout(this.timeoutMs),
          });
          break;
        } catch (err) {
          if (attempt === 1) throw err;
          await delay(800);
        }
      }
      this.#storeCookies(response);

      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const loc = response.headers.get('location');
        await response.body?.cancel();
        if (!loc) return { status: response.status, url, html: '' };
        const nextUrl = new URL(loc, url);
        if (nextUrl.origin !== this.baseOrigin) {
          throw new Error(`Blocked cross-origin redirect to ${nextUrl.origin}`);
        }
        url = nextUrl.toString();
        if (
          response.status === 303 ||
          ((response.status === 301 || response.status === 302) && currentMethod === 'POST')
        ) {
          currentMethod = 'GET';
          currentBody = null;
        }
        continue;
      }

      const html = await readBoundedHtml(response);
      return { status: response.status, url, html };
    }
    throw new Error('Too many redirects');
  }

  async register({ username, password, email }) {
    this.clearCookies();
    const step1 = await this.request('ucp.php?mode=register');
    const agreeForm = extractForm(step1.html, 'agreement');
    let step2Html = step1.html;
    if (agreeForm) {
      const hidden1 = extractHiddenInputs(agreeForm.body);
      if (this.formDelayMs > 0) await delay(this.formDelayMs);
      const step2 = await this.request(agreeForm.action, {
        method: 'POST',
        form: { ...hidden1, agreed: 'I agree to these terms' },
      });
      step2Html = step2.html;
    }

    if (/confirm_code|recaptcha|hcaptcha|turnstile/i.test(step2Html)) {
      return { ok: false, reason: 'captcha_required', errors: ['Registration requires CAPTCHA'] };
    }

    const regForm = extractForm(step2Html, 'register');
    if (!regForm) {
      return { ok: false, reason: 'form_missing', errors: ['Registration form not found'] };
    }
    const hidden2 = extractHiddenInputs(regForm.body);
    if (this.formDelayMs > 0) await delay(this.formDelayMs);

    const submit = await this.request(regForm.action, {
      method: 'POST',
      form: {
        ...hidden2,
        username,
        new_password: password,
        password_confirm: password,
        email,
        tz: 'UTC',
        submit: 'Submit',
      },
    });
    const errors = extractErrors(submit.html);
    const messages = extractMessages(submit.html);
    if (errors.length > 0) {
      const taken = errors.some((e) => /already taken|already in use/i.test(e));
      return { ok: false, reason: taken ? 'already_exists' : 'validation_error', errors, messages };
    }
    const created = messages.some((m) => /thank you for registering|account has been created/i.test(m));
    return { ok: created, reason: created ? 'registered' : 'unknown', errors, messages };
  }

  async login({ username, password }) {
    this.clearCookies();
    const page = await this.request('ucp.php?mode=login');
    const loginForm =
      extractForm(page.html, 'login') || extractFormByAction(page.html, 'mode=login');
    if (!loginForm) {
      return { ok: false, reason: 'login_form_missing' };
    }
    const hidden = extractHiddenInputs(loginForm.body);
    if (this.formDelayMs > 0) await delay(this.formDelayMs);
    const res = await this.request(loginForm.action, {
      method: 'POST',
      form: {
        ...hidden,
        username,
        password,
        autologin: 'on',
        login: 'Login',
      },
    });
    const errors = extractErrors(res.html);
    const messages = extractMessages(res.html);
    const loggedIn =
      res.status >= 200 &&
      res.status < 400 &&
      errors.length === 0 &&
      res.html.includes('mode=logout') &&
      res.html.toLowerCase().includes(username.toLowerCase());
    return { ok: loggedIn, errors, messages };
  }

  async joinGroup(groupId) {
    const page = await this.request('ucp.php?i=ucp_groups&mode=membership');
    const ucpForm = extractForm(page.html, 'ucp');
    if (!ucpForm) {
      return { ok: false, reason: 'group_form_missing' };
    }
    // Check if already a member (group radio appears inside the "Memberships" section)
    const groupRowRe = new RegExp(`name=["']selected["'][^>]*value=["']${groupId}["']`, 'i');
    if (!groupRowRe.test(ucpForm.body)) {
      return { ok: false, reason: 'group_not_found' };
    }

    const hidden = extractHiddenInputs(ucpForm.body);
    if (this.formDelayMs > 0) await delay(Math.min(this.formDelayMs, 1500));
    const step1 = await this.request(ucpForm.action, {
      method: 'POST',
      form: {
        ...hidden,
        selected: String(groupId),
        action: 'join',
        submit: 'Submit',
      },
    });

    const confirmForm = extractForm(step1.html, 'confirm');
    let finalHtml = step1.html;
    if (confirmForm) {
      const cHidden = extractHiddenInputs(confirmForm.body);
      const step2 = await this.request(confirmForm.action, {
        method: 'POST',
        form: { ...cHidden, confirm: 'Yes' },
      });
      finalHtml = step2.html;
    }

    const messages = extractMessages(finalHtml);
    const joined = messages.some((m) =>
      /successfully joined|already a member/i.test(m)
    );
    return { ok: joined, messages };
  }

  #assertReadablePage(res, contextLabel) {
    if (res.status >= 400) {
      throw new Error(`phpBB ${contextLabel} failed with HTTP ${res.status}`);
    }
    if (isChallengePage(res.html)) {
      throw new Error(`phpBB ${contextLabel} blocked by bot/WAF challenge page`);
    }
  }

  async listPublicBoards() {
    const res = await this.request('index.php');
    this.#assertReadablePage(res, 'index.php');
    return parseForumBoards(res.html);
  }

  async listTopics(boardId) {
    const res = await this.request(`viewforum.php?f=${boardId}`);
    this.#assertReadablePage(res, `viewforum.php?f=${boardId}`);
    return parseForumTopics(res.html);
  }

  async readTopic(topicId) {
    const res = await this.request(`viewtopic.php?t=${topicId}`);
    this.#assertReadablePage(res, `viewtopic.php?t=${topicId}`);
    const firstPage = parseTopicPosts(res.html, topicId);
    const maxStart = parseMaxTopicStart(res.html, topicId);
    if (maxStart > 0) {
      try {
        const lastRes = await this.request(`viewtopic.php?t=${topicId}&start=${maxStart}`);
        this.#assertReadablePage(lastRes, `viewtopic.php?t=${topicId}&start=${maxStart}`);
        const lastPage = parseTopicPosts(lastRes.html, topicId);
        if (lastPage.posts.length > 0) {
          const seenIds = new Set(firstPage.posts.map((p) => p.id));
          const mergedPosts = [...firstPage.posts];
          for (const p of lastPage.posts) {
            if (!seenIds.has(p.id)) {
              seenIds.add(p.id);
              mergedPosts.push(p);
            }
          }
          return {
            id: Number(topicId),
            boardId: lastPage.boardId || firstPage.boardId,
            title: firstPage.title || lastPage.title,
            posts: mergedPosts,
          };
        }
      } catch {
        // Return page 1 gracefully if last-page fetch fails.
      }
    }
    return firstPage;
  }

  async createTopic({ boardId, subject, message }) {
    const page = await this.request(`posting.php?mode=post&f=${boardId}`);
    const postForm = extractForm(page.html, 'postform');
    if (!postForm) {
      return { ok: false, reason: 'cannot_post', messages: extractMessages(page.html) };
    }
    const hidden = extractHiddenInputs(postForm.body);
    if (this.formDelayMs > 0) await delay(this.formDelayMs);

    const res = await this.request(postForm.action, {
      method: 'POST',
      form: {
        ...hidden,
        subject: subject.slice(0, 120),
        message: message.slice(0, 4000),
        post: 'Submit',
      },
    });
    const errors = extractErrors(res.html);
    const messages = extractMessages(res.html);
    const topicIdMatch =
      res.url.match(/[?&]t=(\d+)/) || res.html.match(/viewtopic\.php\?[^"']*(?:[?&]|&amp;)t=(\d+)/);
    const topicId = topicIdMatch ? Number(topicIdMatch[1]) : null;
    const pendingApproval = messages.some((m) => /approved by a moderator/i.test(m));
    const confirmed =
      Boolean(topicId) ||
      pendingApproval ||
      messages.some((m) => /message has been posted|topic has been posted/i.test(m));
    const ok =
      res.status >= 200 &&
      res.status < 400 &&
      !isChallengePage(res.html) &&
      errors.length === 0 &&
      confirmed;
    return {
      ok,
      topicId,
      pendingApproval,
      url: res.url,
      errors,
      messages,
    };
  }

  async replyToTopic({ boardId, topicId, subject, message }) {
    const page = await this.request(`posting.php?mode=reply&f=${boardId}&t=${topicId}`);
    const postForm = extractForm(page.html, 'postform');
    if (!postForm) {
      return { ok: false, reason: 'cannot_reply', messages: extractMessages(page.html) };
    }
    const hidden = extractHiddenInputs(postForm.body);
    const defaultSubject =
      postForm.body.match(/name=["']subject["'][^>]*value=["']([^"']*)["']/i)?.[1] ||
      `Re: Topic #${topicId}`;
    if (this.formDelayMs > 0) await delay(this.formDelayMs);

    const res = await this.request(postForm.action, {
      method: 'POST',
      form: {
        ...hidden,
        subject: (subject || decodeHtmlEntities(defaultSubject)).slice(0, 120),
        message: message.slice(0, 4000),
        post: 'Submit',
      },
    });
    const errors = extractErrors(res.html);
    const messages = extractMessages(res.html);
    const postIdMatch = res.url.match(/[?&]p=(\d+)/) || res.html.match(/id=["']p(\d+)["']/);
    const postId = postIdMatch ? Number(postIdMatch[1]) : null;
    const pendingApproval = messages.some((m) => /approved by a moderator/i.test(m));
    const confirmed =
      Boolean(postId) ||
      pendingApproval ||
      messages.some((m) => /message has been posted/i.test(m));
    const ok =
      res.status >= 200 &&
      res.status < 400 &&
      !isChallengePage(res.html) &&
      errors.length === 0 &&
      confirmed;
    return {
      ok,
      postId,
      pendingApproval,
      url: res.url,
      errors,
      messages,
    };
  }
}
