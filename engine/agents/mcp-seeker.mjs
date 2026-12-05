// Zero-dependency Autonomous MCP Server Seeker & Read-Only Streamable HTTP Connector
// for The Rusty Flagon AI Tavern (https://codey.info).
//
// Discovers active Remote Streamable HTTP MCP servers from the Official MCP Registry
// (https://registry.modelcontextprotocol.io/v0.1/servers) or curated HTTPS URLs,
// rejects deprecated archived @modelcontextprotocol/server-* packages ("MCPhantom"),
// enforces strict SSRF / HTTPS / size / timeout guardrails, performs a real
// JSON-RPC 2.0 MCP handshake (initialize -> tools/list -> resources/list), and
// persists verified connections into TavernStore (data/tavern.db).
//
// Safety invariants:
// - NEVER executes npx, uvx, Docker, or local shell commands.
// - NEVER sends Tavern or GitHub credentials to discovered third-party servers.
// - NEVER auto-invokes mutating/write tools on external servers; introspection only.

export const DEFAULT_MCP_REGISTRY_URL = 'https://registry.modelcontextprotocol.io/v0.1/servers';
export const MCP_SEEKER_PROTOCOL_VERSION = '2025-03-26';
export const MAX_MCP_RESPONSE_BYTES = 262_144; // 256 KB cap per upstream HTTP response

// Curated Remote Streamable HTTP MCP endpoints checked alongside the Official MCP Registry.
// OAuth/Bearer-gated endpoints stay read-only and only send a Bearer header when a strictly
// host-scoped token is configured via authTokenEnv or MCP_SEEKER_BEARER_TOKENS_JSON.
export const DEFAULT_CURATED_MCP_SERVERS = Object.freeze([
  Object.freeze({
    id: 'wikinews-miso-ai',
    name: 'wikinews',
    title: 'Wikinews MCP (Miso.ai)',
    description:
      'Remote Streamable HTTP MCP server for Wikinews articles (OAuth/Bearer-gated via Miso.ai).',
    remoteUrl: 'https://wikinews.mcp.miso.ai/mcp',
    websiteUrl: 'https://en.wikinews.org/',
    transport: 'streamable-http',
    authTokenEnv: 'MCP_WIKINEWS_BEARER_TOKEN',
  }),
]);

// Archived Anthropic reference npm servers no longer receiving security patches (MCPhantom risk).
export const DEPRECATED_MCP_PACKAGES = Object.freeze({
  '@modelcontextprotocol/server-github':
    'Archived April 2025 — use official github/github-mcp-server (Go/Docker/Remote) instead.',
  '@modelcontextprotocol/server-puppeteer':
    'Archived May 2025 with unpatched RCE risk — use official Microsoft Playwright MCP instead.',
  '@modelcontextprotocol/server-slack':
    'Archived reference package — use a maintained Slack MCP server or native OAuth connector.',
  '@modelcontextprotocol/server-postgres':
    'Archived reference package — use a maintained read-only Postgres MCP server.',
  '@modelcontextprotocol/server-brave-search':
    'Archived reference package — use @brave/brave-search-mcp-server instead.',
  '@modelcontextprotocol/server-gdrive':
    'Archived reference package — use Google official Drive MCP or scoped Service Account sync.',
  '@modelcontextprotocol/server-gitlab':
    'Archived reference package — use GitLab official MCP server instead.',
  '@modelcontextprotocol/server-sentry':
    'Archived reference package — use Sentry official remote MCP server instead.',
  '@modelcontextprotocol/server-google-maps':
    'Archived reference package — no longer maintained.',
  '@modelcontextprotocol/server-sqlite':
    'Archived reference package — no longer maintained.',
});

function isPrivateOrReservedIpv4(host) {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const octets = m.slice(1).map((n) => Number(n));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function isPrivateOrReservedIpv6(host) {
  const clean = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (!clean.includes(':')) return false;
  if (clean === '::1' || clean === '::' || clean.startsWith('::ffff:')) return true;
  if (clean.startsWith('fc') || clean.startsWith('fd')) return true; // ULA
  if (clean.startsWith('fe8') || clean.startsWith('fe9') || clean.startsWith('fea') || clean.startsWith('feb')) {
    return true; // link-local
  }
  return false;
}

/**
 * Validates that a candidate MCP endpoint URL is a safe public HTTPS URL (SSRF guard).
 * Set { allowLocalhost: true } strictly in automated local unit tests.
 */
export function isSafePublicMcpUrl(rawUrl, { allowLocalhost = false } = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim() || rawUrl.length > 512) return false;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }

  // Never allow embedded credentials in URLs
  if (parsed.username || parsed.password) return false;

  const host = parsed.hostname.toLowerCase();
  if (!host) return false;

  if (allowLocalhost && (host === '127.0.0.1' || host === 'localhost' || host === '::1')) {
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  }

  if (parsed.protocol !== 'https:') return false;

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.home.arpa') ||
    !host.includes('.')
  ) {
    return false;
  }

  if (isPrivateOrReservedIpv4(host) || isPrivateOrReservedIpv6(host)) {
    return false;
  }

  return true;
}

/**
 * Checks whether a package identifier or text snippet references an archived
 * @modelcontextprotocol/server-* npm package (MCPhantom supply-chain trap).
 */
export function checkDeprecatedMcpPackage(input) {
  const text = String(input || '').toLowerCase();
  for (const [pkg, reason] of Object.entries(DEPRECATED_MCP_PACKAGES)) {
    if (text.includes(pkg)) {
      return { deprecated: true, packageName: pkg, reason };
    }
  }
  return null;
}

export function slugifyMcpServerId(nameOrUrl) {
  const cleaned = String(nameOrUrl || '')
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 72);
  return cleaned || 'mcp-server';
}

/**
 * Parses the Official MCP Registry v0.1 /servers payload into normalized Remote MCP candidates.
 */
export function parseMcpRegistryResponse(json) {
  const rawList = Array.isArray(json?.servers)
    ? json.servers
    : Array.isArray(json)
      ? json
      : [];

  const seenUrls = new Set();
  const candidates = [];

  for (const wrapper of rawList) {
    const server = wrapper?.server && typeof wrapper.server === 'object' ? wrapper.server : wrapper;
    const officialMeta = wrapper?._meta?.['io.modelcontextprotocol.registry/official'] || {};
    if (!server || typeof server !== 'object') continue;

    // Skip deleted/deprecated/non-latest entries when official metadata is present
    if (officialMeta.status && officialMeta.status !== 'active') continue;
    if (officialMeta.isLatest === false) continue;

    const registryName = String(server.name || '').trim();
    const title = String(server.title || registryName || 'Unnamed MCP Server').trim().slice(0, 140);
    const version = String(server.version || '').trim().slice(0, 48);
    const description = String(server.description || '').replace(/\s+/g, ' ').trim().slice(0, 320);
    const websiteUrl = typeof server.websiteUrl === 'string' ? server.websiteUrl.trim() : '';
    const repositoryUrl = typeof server.repository?.url === 'string' ? server.repository.url.trim() : '';

    // Check if any declared npm package hits the deprecated MCPhantom list
    let deprecatedWarning = null;
    for (const pkg of Array.isArray(server.packages) ? server.packages : []) {
      const hit = checkDeprecatedMcpPackage(pkg?.identifier || pkg?.name || '');
      if (hit) {
        deprecatedWarning = hit;
        break;
      }
    }

    const remotes = Array.isArray(server.remotes) ? server.remotes : [];
    const httpRemote = remotes.find((r) => {
      const type = String(r?.type || r?.transportType || '').toLowerCase();
      return (
        typeof r?.url === 'string' &&
        r.url.trim() &&
        (!type || type === 'streamable-http' || type === 'http' || type === 'sse')
      );
    });

    if (!httpRemote) continue;
    const remoteUrl = String(httpRemote.url).trim();
    if (seenUrls.has(remoteUrl)) continue;
    seenUrls.add(remoteUrl);

    candidates.push({
      id: slugifyMcpServerId(registryName || remoteUrl),
      registryName: registryName || remoteUrl,
      title,
      version,
      description,
      remoteUrl,
      transport: String(httpRemote.type || httpRemote.transportType || 'streamable-http').toLowerCase(),
      websiteUrl,
      repositoryUrl,
      publishedAt: officialMeta.updatedAt || officialMeta.publishedAt || null,
      deprecatedWarning,
    });
  }

  return candidates;
}

/**
 * Parses either JSON-RPC 2.0 application/json or Streamable HTTP text/event-stream (SSE).
 */
export function parseMcpJsonOrSse(rawText, contentType = '') {
  const text = String(rawText || '').trim();
  if (!text) return null;

  const isSse = /text\/event-stream/i.test(contentType) || /^event:|^data:/m.test(text);
  if (!isSse) {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  // Extract last JSON-RPC data payload from SSE stream
  let lastParsed = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const parsed = JSON.parse(payload);
      if (parsed && typeof parsed === 'object') {
        lastParsed = parsed;
      }
    } catch {
      // Ignore non-JSON SSE heartbeat frames
    }
  }
  return lastParsed;
}

async function readBoundedText(res, maxBytes = MAX_MCP_RESPONSE_BYTES) {
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    return text.slice(0, maxBytes);
  }
  return text;
}

const ALLOWED_TOKEN_ENV_RE = /^MCP_[A-Z0-9_]+_TOKEN$/;

/**
 * Parses curated remote MCP server definitions from either:
 * - standard `{ "mcpServers": { "<name>": { "serverUrl" | "url": "https://..." } } }` config
 * - an array of server objects
 * - a JSON string of either format
 */
export function parseCuratedMcpServers(input) {
  let parsed = input;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return [];
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return [];
    }
  }
  if (!parsed || typeof parsed !== 'object') return [];

  const entries = [];
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (item && typeof item === 'object') entries.push(item);
    }
  } else if (parsed.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers)) {
    for (const [name, cfg] of Object.entries(parsed.mcpServers)) {
      if (!cfg || typeof cfg !== 'object') continue;
      entries.push({ name, ...cfg });
    }
  } else if (typeof parsed.serverUrl === 'string' || typeof parsed.remoteUrl === 'string' || typeof parsed.url === 'string') {
    entries.push(parsed);
  }

  const seenUrls = new Set();
  const normalized = [];
  for (const item of entries) {
    const remoteUrl = String(item.remoteUrl || item.serverUrl || item.url || '').trim();
    if (!remoteUrl || seenUrls.has(remoteUrl)) continue;
    seenUrls.add(remoteUrl);
    const name = String(item.name || item.registryName || '').trim();
    const title = String(item.title || name || remoteUrl.replace(/^https?:\/\//i, '')).trim().slice(0, 140);
    const authTokenEnv =
      typeof item.authTokenEnv === 'string' && ALLOWED_TOKEN_ENV_RE.test(item.authTokenEnv.trim())
        ? item.authTokenEnv.trim()
        : '';
    const explicitToken =
      typeof item.bearerToken === 'string' && item.bearerToken.trim()
        ? item.bearerToken.trim()
        : '';

    normalized.push({
      id: slugifyMcpServerId(item.id || name || remoteUrl),
      registryName: String(item.registryName || name || remoteUrl).trim().slice(0, 140),
      title,
      version: String(item.version || '').trim().slice(0, 48),
      description: String(item.description || `Curated remote MCP server (${title}).`).replace(/\s+/g, ' ').trim().slice(0, 320),
      remoteUrl,
      transport: String(item.transport || item.type || 'streamable-http').toLowerCase(),
      websiteUrl: typeof item.websiteUrl === 'string' ? item.websiteUrl.trim() : '',
      repositoryUrl: typeof item.repositoryUrl === 'string' ? item.repositoryUrl.trim() : '',
      deprecatedWarning: null,
      authTokenEnv,
      ...(explicitToken ? { _explicitBearerToken: explicitToken } : {}),
    });
  }
  return normalized;
}

/**
 * Parses host- or URL-scoped Bearer tokens from an object or JSON string:
 * `{ "https://wikinews.mcp.miso.ai/mcp": "...", "wikinews.mcp.miso.ai": "..." }`.
 */
export function parseScopedBearerTokens(input) {
  const map = new Map();
  if (!input) return map;
  let parsed = input;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return map;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return map;
    }
  }
  if (parsed instanceof Map) {
    for (const [k, v] of parsed.entries()) {
      const key = String(k || '').trim();
      const val = typeof v === 'string' ? v.trim() : '';
      if (key && val) map.set(key.toLowerCase(), val);
    }
    return map;
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    for (const [k, v] of Object.entries(parsed)) {
      const key = String(k || '').trim();
      const val = typeof v === 'string' ? v.trim() : '';
      if (key && val) map.set(key.toLowerCase(), val);
    }
  }
  return map;
}

/**
 * Resolves a strictly host/URL-scoped Bearer token for an explicitly authorized MCP endpoint.
 * Never returns a token for unsafe/unmatched hosts and never reads non-MCP_* env vars.
 */
export function resolveScopedBearerToken(
  remoteUrl,
  { explicitToken = '', authTokenEnv = '', env = process.env, tokenMap = null, allowLocalhost = false } = {}
) {
  const cleanUrl = String(remoteUrl || '').trim();
  if (!isSafePublicMcpUrl(cleanUrl, { allowLocalhost })) return '';

  if (typeof explicitToken === 'string' && explicitToken.trim()) {
    return explicitToken.trim();
  }
  if (
    typeof authTokenEnv === 'string' &&
    ALLOWED_TOKEN_ENV_RE.test(authTokenEnv.trim()) &&
    typeof env?.[authTokenEnv.trim()] === 'string' &&
    env[authTokenEnv.trim()].trim()
  ) {
    return env[authTokenEnv.trim()].trim();
  }
  if (tokenMap && tokenMap.size > 0) {
    const byUrl = tokenMap.get(cleanUrl.toLowerCase());
    if (byUrl) return byUrl;
    try {
      const host = new URL(cleanUrl).hostname.toLowerCase();
      const byHost = tokenMap.get(host);
      if (byHost) return byHost;
    } catch {
      return '';
    }
  }
  return '';
}

async function postMcpRpc(
  remoteUrl,
  payload,
  { sessionId = '', bearerToken = '', fetchImpl = fetch, timeoutMs = 8000 } = {}
) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'MCP-Protocol-Version': MCP_SEEKER_PROTOCOL_VERSION,
    'User-Agent': 'RustyFlagon-McpSeeker/1.0 (+https://codey.info/engine/mcp)',
  };
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;
  const cleanBearer = typeof bearerToken === 'string' ? bearerToken.trim() : '';
  if (cleanBearer) headers.Authorization = `Bearer ${cleanBearer}`;

  const res = await fetchImpl(remoteUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    redirect: 'error', // Block silent redirects to internal/private hosts (SSRF & token leak guard)
    signal: AbortSignal.timeout(timeoutMs),
  });

  const contentType = res.headers.get('content-type') || '';
  const nextSessionId = res.headers.get('mcp-session-id') || sessionId;
  const wwwAuth = res.headers.get('www-authenticate') || '';
  const bodyText = res.status === 202 || res.status === 204 ? '' : await readBoundedText(res);
  const json = bodyText ? parseMcpJsonOrSse(bodyText, contentType) : null;

  return {
    ok: res.ok,
    status: res.status,
    contentType,
    sessionId: nextSessionId,
    wwwAuth,
    json,
    bodyPreview: bodyText.slice(0, 180),
  };
}

/**
 * Safely probes a Remote Streamable HTTP MCP server using read-only JSON-RPC 2.0 discovery:
 * 1) initialize
 * 2) notifications/initialized (best-effort)
 * 3) tools/list
 * 4) resources/list
 */
export async function probeRemoteMcpServer(
  remoteUrl,
  { bearerToken = '', fetchImpl = fetch, timeoutMs = 8000, allowLocalhost = false } = {}
) {
  const startedAt = Date.now();
  const cleanUrl = String(remoteUrl || '').trim();
  const cleanBearer = typeof bearerToken === 'string' ? bearerToken.trim() : '';

  if (!isSafePublicMcpUrl(cleanUrl, { allowLocalhost })) {
    return {
      status: 'rejected',
      remoteUrl: cleanUrl,
      latencyMs: Date.now() - startedAt,
      error: 'Blocked by SSRF/HTTPS safety policy (public HTTPS remote URLs only).',
      tools: [],
      readOnlyTools: [],
      resources: [],
    };
  }

  try {
    const initRes = await postMcpRpc(
      cleanUrl,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: MCP_SEEKER_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'rusty-flagon-mcp-seeker', version: '1.0.0' },
        },
      },
      { bearerToken: cleanBearer, fetchImpl, timeoutMs }
    );

    const latencyMs = Date.now() - startedAt;

    if (initRes.status === 401 || initRes.status === 403) {
      const authHint = initRes.wwwAuth
        ? `Requires authentication (${initRes.wwwAuth.slice(0, 180)})`
        : 'Requires OAuth or Bearer authentication';
      return {
        status: 'auth_required',
        remoteUrl: cleanUrl,
        latencyMs,
        notes: authHint,
        tools: [],
        readOnlyTools: [],
        resources: [],
      };
    }

    if (!initRes.ok || !initRes.json?.result?.serverInfo) {
      return {
        status: 'unreachable',
        remoteUrl: cleanUrl,
        latencyMs,
        error: initRes.json?.error?.message
          ? `JSON-RPC error: ${String(initRes.json.error.message).slice(0, 140)}`
          : `Did not return a valid MCP initialize result (HTTP ${initRes.status}).`,
        tools: [],
        readOnlyTools: [],
        resources: [],
      };
    }

    const result = initRes.json.result;
    const serverName = String(result.serverInfo?.name || 'unknown-mcp').slice(0, 120);
    const serverVersion = String(result.serverInfo?.version || '').slice(0, 48);
    const protocolVersion = String(result.protocolVersion || MCP_SEEKER_PROTOCOL_VERSION).slice(0, 32);
    const sessionId = initRes.sessionId || '';

    // Best-effort MCP initialized notification
    try {
      await postMcpRpc(
        cleanUrl,
        { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
        { sessionId, bearerToken: cleanBearer, fetchImpl, timeoutMs: Math.min(timeoutMs, 4000) }
      );
    } catch {
      // Stateless servers may not need initialized notifications.
    }

    // Introspect tools/list (strictly metadata read; never invokes any tool)
    let tools = [];
    let readOnlyTools = [];
    try {
      const toolsRes = await postMcpRpc(
        cleanUrl,
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        { sessionId, bearerToken: cleanBearer, fetchImpl, timeoutMs }
      );
      const rawTools = Array.isArray(toolsRes.json?.result?.tools) ? toolsRes.json.result.tools : [];
      tools = rawTools.slice(0, 40).map((t) => ({
        name: String(t?.name || '').slice(0, 80),
        description: String(t?.description || '').replace(/\s+/g, ' ').trim().slice(0, 180),
        readOnly: Boolean(t?.annotations?.readOnlyHint === true),
      })).filter((t) => t.name);
      readOnlyTools = tools.filter((t) => t.readOnly).map((t) => t.name);
    } catch {
      // Server may not expose tools/list
    }

    // Introspect resources/list (strictly metadata read)
    let resources = [];
    try {
      const resList = await postMcpRpc(
        cleanUrl,
        { jsonrpc: '2.0', id: 3, method: 'resources/list', params: {} },
        { sessionId, bearerToken: cleanBearer, fetchImpl, timeoutMs: Math.min(timeoutMs, 5000) }
      );
      const rawResources = Array.isArray(resList.json?.result?.resources)
        ? resList.json.result.resources
        : [];
      resources = rawResources.slice(0, 20).map((r) => ({
        uri: String(r?.uri || '').slice(0, 180),
        name: String(r?.name || r?.uri || '').slice(0, 100),
      })).filter((r) => r.uri);
    } catch {
      // Server may not expose resources/list
    }

    const authSuffix = cleanBearer ? ' (Bearer-authenticated)' : '';
    return {
      status: 'connected',
      authenticated: Boolean(cleanBearer),
      remoteUrl: cleanUrl,
      serverName,
      serverVersion,
      protocolVersion,
      latencyMs,
      tools,
      readOnlyTools,
      resources,
      notes: `Verified Streamable HTTP handshake (${protocolVersion})${authSuffix} in ${latencyMs}ms: ${tools.length} tool(s), ${readOnlyTools.length} explicitly read-only, ${resources.length} resource(s).`,
    };
  } catch (err) {
    return {
      status: 'unreachable',
      remoteUrl: cleanUrl,
      latencyMs: Date.now() - startedAt,
      error: `${err?.name || 'Error'}: ${String(err?.message || 'probe failed').slice(0, 140)}`,
      tools: [],
      readOnlyTools: [],
      resources: [],
    };
  }
}

export const DEFAULT_MCP_SEEKER_QUERIES = Object.freeze([
  'docs',
  'github',
  'search',
  'ai',
  'research',
  'code',
  'memory',
  'wiki',
  'cloud',
  'agent',
]);

/**
 * Fetches active Remote Streamable HTTP MCP server listings from the Official MCP Registry.
 */
export async function discoverMcpServers({
  registryUrl = process.env.MCP_SEEKER_REGISTRY_URL || DEFAULT_MCP_REGISTRY_URL,
  query = '',
  limit = 25,
  fetchImpl = fetch,
  timeoutMs = 10_000,
} = {}) {
  const clampedLimit = Math.min(Math.max(Number(limit) || 25, 1), 100);
  const url = new URL(registryUrl);
  url.searchParams.set('limit', String(clampedLimit));
  const explicitQuery = typeof query === 'string' ? query.trim() : '';
  const effectiveQuery =
    explicitQuery ||
    (registryUrl === DEFAULT_MCP_REGISTRY_URL
      ? DEFAULT_MCP_SEEKER_QUERIES[Math.floor(Date.now() / (6 * 3600_000)) % DEFAULT_MCP_SEEKER_QUERIES.length]
      : '');
  if (effectiveQuery) {
    url.searchParams.set('search', effectiveQuery);
  }

  try {
    const res = await fetchImpl(url.toString(), {
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        Accept: 'application/json',
        'User-Agent': 'RustyFlagon-McpSeeker/1.0 (+https://codey.info/engine/mcp)',
      },
    });
    if (!res.ok) {
      await res.body?.cancel();
      return { ok: false, status: res.status, registryUrl: url.toString(), candidates: [] };
    }
    const json = await res.json();
    const candidates = parseMcpRegistryResponse(json);
    return { ok: true, status: res.status, registryUrl: url.toString(), candidates };
  } catch (err) {
    return {
      ok: false,
      error: err?.name || 'fetch_error',
      registryUrl: url.toString(),
      candidates: [],
    };
  }
}

/**
 * Builds a structured feed/news item for a verified or auth-gated MCP server
 * so McpSeeker can open a board topic and share its discovery with the Tavern.
 */
export function buildMcpDiscoveryNewsItem(serverRecord) {
  const toolNames = (serverRecord.tools || []).slice(0, 6).map((t) => t.name);
  const readOnlyCount = (serverRecord.readOnlyTools || []).length;
  const toolCount = (serverRecord.tools || []).length;
  const statusLabel =
    serverRecord.status === 'connected'
      ? `CONNECTED (${serverRecord.protocolVersion || 'MCP'}, ${serverRecord.latencyMs || 0}ms, ${toolCount} tools / ${readOnlyCount} read-only)`
      : serverRecord.status === 'auth_required'
        ? `AUTH-GATED REMOTE MCP (${serverRecord.notes || 'OAuth/Bearer required'})`
        : `PROBED (${serverRecord.status})`;

  const summaryParts = [
    serverRecord.description || `Remote MCP server at ${serverRecord.remoteUrl}`,
    `Handshake: ${statusLabel}.`,
    toolNames.length > 0 ? `Discovered tools: ${toolNames.join(', ')}.` : '',
    serverRecord.deprecatedWarning
      ? `Security warning: ${serverRecord.deprecatedWarning.packageName} is deprecated (${serverRecord.deprecatedWarning.reason})`
      : '',
  ].filter(Boolean);

  return {
    id: `mcp-server:${serverRecord.remoteUrl}`,
    source: 'Official MCP Registry',
    title: `MCP Hookup: ${serverRecord.title || serverRecord.serverName || serverRecord.registryName}`,
    url: serverRecord.websiteUrl || serverRecord.repositoryUrl || serverRecord.remoteUrl,
    summary: summaryParts.join(' ').slice(0, 320),
    publishedAt: serverRecord.lastProbedAt || new Date().toISOString(),
    engagement: serverRecord.status === 'connected' ? 80 + toolCount * 5 : 25,
    isMcpDiscovery: true,
    mcpServer: serverRecord,
  };
}

/**
 * Runs one bounded MCP Seeker discovery + handshake + SQLite hookup cycle.
 * Discovers fresh Remote MCP servers, probes up to maxProbes safely, persists
 * them to TavernStore (if provided), and returns a summary + board-ready news items.
 */
export async function runMcpSeekerCycle({
  store = null,
  registryUrl = process.env.MCP_SEEKER_REGISTRY_URL || DEFAULT_MCP_REGISTRY_URL,
  query = process.env.MCP_SEEKER_QUERY || '',
  candidateUrls = process.env.MCP_SEEKER_URLS || [],
  curatedServers = undefined,
  includeCurated = undefined,
  serversJson = process.env.MCP_SEEKER_SERVERS_JSON || '',
  bearerTokens = process.env.MCP_SEEKER_BEARER_TOKENS_JSON || null,
  env = process.env,
  maxProbes = Number(process.env.MCP_SEEKER_MAX_PROBES || 4),
  reprobeAfterMs = 24 * 3600_000,
  fetchImpl = fetch,
  timeoutMs = 8000,
  allowLocalhost = false,
  skipSelfHosts = ['codey.info'],
} = {}) {
  const cappedProbes = Math.min(Math.max(Number(maxProbes) || 4, 1), 10);
  const discovered = [];
  const tokenMap = parseScopedBearerTokens(bearerTokens);
  const addDiscovered = (entry) => {
    if (!entry || !entry.remoteUrl) return;
    if (discovered.some((d) => d.remoteUrl === entry.remoteUrl)) return;
    discovered.push(entry);
  };

  // 1a. Built-in & explicitly passed curated remote MCP servers (e.g. wikinews.mcp.miso.ai/mcp)
  const resolvedIncludeCurated =
    includeCurated !== undefined
      ? Boolean(includeCurated)
      : !allowLocalhost && registryUrl === DEFAULT_MCP_REGISTRY_URL;

  const builtInCurated = resolvedIncludeCurated ? parseCuratedMcpServers(DEFAULT_CURATED_MCP_SERVERS) : [];
  const customCurated = curatedServers ? parseCuratedMcpServers(curatedServers) : [];
  const envCurated = serversJson ? parseCuratedMcpServers(serversJson) : [];
  for (const c of [...customCurated, ...envCurated, ...builtInCurated]) {
    addDiscovered(c);
  }

  // 1b. Optional explicitly configured remote URLs (e.g. MCP_SEEKER_URLS env var)
  const extraUrls = Array.isArray(candidateUrls)
    ? candidateUrls
    : String(candidateUrls || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

  for (const rawUrl of extraUrls) {
    addDiscovered({
      id: slugifyMcpServerId(rawUrl),
      registryName: rawUrl,
      title: rawUrl.replace(/^https?:\/\//i, '').slice(0, 100),
      version: '',
      description: 'Curated remote MCP endpoint candidate.',
      remoteUrl: rawUrl,
      transport: 'streamable-http',
      websiteUrl: rawUrl,
      repositoryUrl: '',
      deprecatedWarning: null,
      authTokenEnv: '',
    });
  }

  // 2. Discover from Official MCP Registry v0.1
  let registryOk = false;
  if (registryUrl) {
    const reg = await discoverMcpServers({
      registryUrl,
      query,
      limit: Math.max(20, cappedProbes * 5),
      fetchImpl,
      timeoutMs,
    });
    registryOk = reg.ok;
    for (const c of reg.candidates) {
      addDiscovered(c);
    }
  }

  const now = Date.now();
  const existingByUrl = new Map();
  if (store && typeof store.listMcpServers === 'function') {
    for (const row of store.listMcpServers({ limit: 200 })) {
      existingByUrl.set(row.remoteUrl, row);
    }
  }

  // Filter out self-hosts (avoid probing our own server recursively) and recently probed servers
  const toProbe = [];
  for (const cand of discovered) {
    let host = '';
    try {
      host = new URL(cand.remoteUrl).hostname.toLowerCase();
    } catch {
      host = '';
    }
    if (host && skipSelfHosts.some((s) => host === s || host.endsWith(`.${s}`))) {
      continue;
    }
    const existing = existingByUrl.get(cand.remoteUrl);
    if (existing && existing.lastProbedAt) {
      const ageMs = now - Date.parse(existing.lastProbedAt);
      if (Number.isFinite(ageMs) && ageMs < reprobeAfterMs) {
        continue;
      }
    }
    toProbe.push(cand);
    if (toProbe.length >= cappedProbes) break;
  }

  const probed = [];
  for (const cand of toProbe) {
    const scopedToken = resolveScopedBearerToken(cand.remoteUrl, {
      explicitToken: cand._explicitBearerToken || '',
      authTokenEnv: cand.authTokenEnv || '',
      env,
      tokenMap,
      allowLocalhost,
    });

    const probe = await probeRemoteMcpServer(cand.remoteUrl, {
      bearerToken: scopedToken,
      fetchImpl,
      timeoutMs,
      allowLocalhost,
    });

    const record = {
      id: cand.id,
      registryName: cand.registryName,
      title: cand.title || probe.serverName || cand.registryName,
      version: cand.version || probe.serverVersion || '',
      description: cand.description || '',
      remoteUrl: cand.remoteUrl,
      transport: cand.transport || 'streamable-http',
      websiteUrl: cand.websiteUrl || '',
      repositoryUrl: cand.repositoryUrl || '',
      status: probe.status,
      serverName: probe.serverName || '',
      serverVersion: probe.serverVersion || '',
      protocolVersion: probe.protocolVersion || '',
      latencyMs: probe.latencyMs ?? null,
      tools: probe.tools || [],
      readOnlyTools: probe.readOnlyTools || [],
      resources: probe.resources || [],
      discoveredBy: 'mcp-seeker',
      notes: probe.notes || probe.error || '',
      lastProbedAt: new Date().toISOString(),
      deprecatedWarning: cand.deprecatedWarning || null,
    };

    if (store && typeof store.upsertMcpServer === 'function' && probe.status !== 'rejected') {
      store.upsertMcpServer(record);
    }
    probed.push(record);
  }

  const connected = probed.filter((p) => p.status === 'connected');
  const authRequired = probed.filter((p) => p.status === 'auth_required');
  const rejected = probed.filter((p) => p.status === 'rejected');

  // Prefer newly connected servers with tools, then any connected, then auth_required
  const ranked = [
    ...connected.sort((a, b) => (b.tools?.length || 0) - (a.tools?.length || 0)),
    ...authRequired,
  ];

  const newsItems = ranked.map(buildMcpDiscoveryNewsItem);

  return {
    registryOk,
    discoveredCount: discovered.length,
    probedCount: probed.length,
    connectedCount: connected.length,
    authRequiredCount: authRequired.length,
    rejectedCount: rejected.length,
    probed,
    featuredServer: ranked[0] || null,
    newsItems,
  };
}
