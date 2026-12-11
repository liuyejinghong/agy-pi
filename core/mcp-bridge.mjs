import { spawnSync } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';

export const BLOCKED_MCP_SERVERS = Object.freeze([
  'magpie',
  'blender',
  'chrome-devtools',
  'playwright',
]);

export const DEFAULT_WEB_MCP_KEYWORDS = Object.freeze([
  'web',
  'search',
  'fetch',
  'reader',
  'zread',
  'github',
  'exa',
  'tavily',
  'perplexity',
  'brave',
  'context7',
  'deepwiki',
  'docs',
  'firecrawl',
]);

const SAFE_FORWARD_REQ_HEADERS = new Set([
  'content-type',
  'accept',
  'mcp-session-id',
  'mcp-protocol-version',
  'last-event-id',
]);

const SAFE_FORWARD_RES_HEADERS = new Set([
  'content-type',
  'mcp-session-id',
  'mcp-protocol-version',
  'cache-control',
]);

export function isBlockedMcpServer(name) {
  const lower = String(name || '').toLowerCase();
  return BLOCKED_MCP_SERVERS.some((blocked) => lower === blocked || lower.includes(blocked));
}

function matchesWebKeyword(name) {
  const lower = String(name || '').toLowerCase();
  return DEFAULT_WEB_MCP_KEYWORDS.some((kw) => lower.includes(kw));
}

export function expandHeaderValue(rawValue, { allowCommand = true, env = process.env } = {}) {
  if (typeof rawValue !== 'string') return '';
  let value = rawValue;

  if (value.startsWith('!')) {
    if (!allowCommand) {
      throw new Error('Command header expansion is disabled.');
    }
    const cmd = value.slice(1).trim();
    if (!cmd) return '';
    const res = spawnSync('sh', ['-c', cmd], {
      encoding: 'utf8',
      timeout: 5000,
      env,
    });
    if (res.error) {
      throw new Error(`Failed to expand MCP header command: ${res.error.message}`);
    }
    if (res.status !== 0) {
      throw new Error(`MCP header command exited with status ${res.status}`);
    }
    return (res.stdout || '').trim();
  }

  value = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, key) => {
    return env[key] !== undefined ? String(env[key]) : '';
  });
  return value;
}

export function discoverHostMcpServers({
  sourceAgentDir,
  extraConfigPaths = [],
  allowlist = null,
} = {}) {
  const configPaths = [];
  if (sourceAgentDir) {
    configPaths.push(join(sourceAgentDir, 'mcp.json'));
  }
  for (const p of extraConfigPaths) {
    if (typeof p === 'string' && p.trim()) {
      configPaths.push(p.trim());
    }
  }

  // Explicit empty allowlist ([]) disables all servers; null/undefined uses web-keyword auto-discovery.
  if (Array.isArray(allowlist) && allowlist.length === 0) {
    return [];
  }
  const allowSet =
    Array.isArray(allowlist)
      ? new Set(allowlist.map((s) => String(s).trim()).filter(Boolean))
      : null;
  if (allowSet && allowSet.size === 0) {
    return [];
  }

  const discovered = new Map();

  for (const cfgPath of configPaths) {
    if (!existsSync(cfgPath)) continue;
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(cfgPath, 'utf8'));
    } catch {
      continue;
    }
    const rawMap =
      (parsed?.mcpServers && typeof parsed.mcpServers === 'object' ? parsed.mcpServers : null) ||
      (parsed?.servers && typeof parsed.servers === 'object' ? parsed.servers : null);
    if (!rawMap) continue;

    for (const [name, def] of Object.entries(rawMap)) {
      if (!def || typeof def !== 'object') continue;
      if (def.enabled === false || def.disabled === true) continue;
      if (isBlockedMcpServer(name)) continue;

      const url = typeof def.url === 'string' ? def.url.trim() : '';
      let parsedUrl = null;
      try {
        parsedUrl = new URL(url);
      } catch {
        parsedUrl = null;
      }
      if (!parsedUrl || (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:')) {
        // Only proxy valid HTTP/HTTPS MCP servers; never expose host stdio commands.
        continue;
      }

      if (allowSet) {
        if (!allowSet.has(name)) continue;
      } else if (!matchesWebKeyword(name) && def.allowWorker !== true && def.webBridge !== true) {
        continue;
      }

      const headers =
        def.headers && typeof def.headers === 'object' && !Array.isArray(def.headers)
          ? { ...def.headers }
          : {};

      discovered.set(name, {
        name,
        url,
        headers,
        deferred: Boolean(def.deferred || def.deferLoading),
      });
    }
  }

  return Array.from(discovered.values());
}

function tokensEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function readRequestBody(req, { maxBytes = 8 * 1024 * 1024, signal } = {}) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let total = 0;
    const onAbort = () => {
      rejectBody(Object.assign(new Error('MCP bridge upload timed out.'), { name: 'AbortError' }));
      req.destroy();
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        cleanup();
        rejectBody(new Error('MCP bridge request body exceeded limit.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      cleanup();
      resolveBody(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      cleanup();
      rejectBody(err);
    });
  });
}

export async function startMcpBridge({
  servers = [],
  bindHost = '127.0.0.1',
  requestTimeoutMs = 60_000,
  allowCommandHeaders = true,
  env = process.env,
} = {}) {
  const bridgeToken = randomBytes(24).toString('hex');
  const upstreamByName = new Map();

  for (const srv of servers) {
    if (!srv || typeof srv.name !== 'string' || !srv.url) continue;
    if (isBlockedMcpServer(srv.name)) continue;

    const expandedHeaders = {};
    if (srv.headers && typeof srv.headers === 'object') {
      for (const [key, rawVal] of Object.entries(srv.headers)) {
        if (typeof rawVal !== 'string') continue;
        const expanded = expandHeaderValue(rawVal, {
          allowCommand: allowCommandHeaders,
          env,
        });
        if (expanded) {
          expandedHeaders[key] = expanded;
        }
      }
    }

    let parsedUpstreamUrl;
    try {
      parsedUpstreamUrl = new URL(srv.url);
      if (parsedUpstreamUrl.protocol !== 'http:' && parsedUpstreamUrl.protocol !== 'https:') {
        continue;
      }
    } catch {
      continue;
    }

    upstreamByName.set(srv.name, {
      name: srv.name,
      url: parsedUpstreamUrl.toString(),
      headers: expandedHeaders,
      deferred: Boolean(srv.deferred),
    });
  }

  const activeControllers = new Set();

  const server = http.createServer(async (req, res) => {
    const controller = new AbortController();
    activeControllers.add(controller);
    let idleTimer = null;
    const resetIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => controller.abort(), requestTimeoutMs);
      idleTimer.unref();
    };
    resetIdleTimer();

    const onResClose = () => {
      if (!res.writableEnded) {
        controller.abort();
      }
    };
    res.once('close', onResClose);

    try {
      const tokenHeader = req.headers['x-agy-pi-bridge-token'];
      const tokenValue = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
      if (!tokensEqual(tokenValue || '', bridgeToken)) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'forbidden' }));
        return;
      }

      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const match = reqUrl.pathname.match(/^\/mcp\/([^/]+)(\/.*)?$/);
      if (!match) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not_found' }));
        return;
      }

      let serverName;
      try {
        serverName = decodeURIComponent(match[1]);
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_server_name' }));
        return;
      }

      const upstream = upstreamByName.get(serverName);
      if (!upstream) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unknown_mcp_server' }));
        return;
      }

      const extraPath = match[2] || '';
      if (extraPath && extraPath !== '/') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'path_not_allowed' }));
        return;
      }

      const method = (req.method || 'POST').toUpperCase();
      if (!['POST', 'GET', 'DELETE', 'OPTIONS'].includes(method)) {
        res.writeHead(405, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'method_not_allowed' }));
        return;
      }

      // Lock upstream target URL (never allow caller to append paths or override query string)
      const targetUrl = new URL(upstream.url);

      const forwardHeaders = { ...upstream.headers };
      for (const [k, v] of Object.entries(req.headers)) {
        const lower = k.toLowerCase();
        if (SAFE_FORWARD_REQ_HEADERS.has(lower) && typeof v === 'string') {
          forwardHeaders[lower] = v;
        }
      }

      const hasBody = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
      const bodyBuf = hasBody ? await readRequestBody(req, { signal: controller.signal }) : undefined;

      // Never follow redirects automatically so host-expanded custom headers cannot leak cross-origin
      const upstreamRes = await fetch(targetUrl, {
        method,
        headers: forwardHeaders,
        body: hasBody && bodyBuf && bodyBuf.length > 0 ? bodyBuf : undefined,
        redirect: 'manual',
        signal: controller.signal,
      });

      const resHeaders = {};
      upstreamRes.headers.forEach((val, key) => {
        if (SAFE_FORWARD_RES_HEADERS.has(key.toLowerCase())) {
          resHeaders[key] = val;
        }
      });

      res.writeHead(upstreamRes.status, resHeaders);

      if (!upstreamRes.body) {
        res.end();
        return;
      }

      const reader = upstreamRes.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        resetIdleTimer();
        if (res.destroyed || res.writableEnded) {
          await reader.cancel();
          break;
        }
        const ok = res.write(Buffer.from(value));
        if (!ok && !res.destroyed) {
          await new Promise((resolveDrain) => res.once('drain', resolveDrain));
        }
      }
      if (!res.writableEnded) {
        res.end();
      }
    } catch (err) {
      if (!res.headersSent) {
        const status = err?.name === 'AbortError' ? 504 : 502;
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: status === 504 ? 'upstream_timeout' : 'upstream_error',
            message: err?.message || 'MCP bridge request failed',
          })
        );
      } else if (!res.destroyed) {
        res.destroy();
      }
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      res.off('close', onResClose);
      activeControllers.delete(controller);
    }
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, bindHost, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  const mcpServers = {};
  const serverNames = [];
  const deferredServerNames = [];

  for (const [name, srv] of upstreamByName.entries()) {
    serverNames.push(name);
    if (srv.deferred) {
      deferredServerNames.push(name);
    }
    mcpServers[name] = {
      url: `http://${bindHost}:${port}/mcp/${encodeURIComponent(name)}`,
      headers: {
        'x-agy-pi-bridge-token': bridgeToken,
      },
      ...(srv.deferred ? { deferred: true } : {}),
    };
  }

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    for (const ctrl of activeControllers) {
      try {
        ctrl.abort();
      } catch {
        // ignore
      }
    }
    activeControllers.clear();
    await new Promise((resolveClose) => {
      server.close(() => resolveClose());
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
    });
  };

  return {
    host: bindHost,
    port,
    bridgeToken,
    serverNames,
    deferredServerNames,
    mcpConfig: { mcpServers },
    close,
  };
}
