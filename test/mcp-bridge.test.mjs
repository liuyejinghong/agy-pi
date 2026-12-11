import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  discoverHostMcpServers,
  expandHeaderValue,
  startMcpBridge,
} from '../core/mcp-bridge.mjs';

const tempDirs = [];

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe('core/mcp-bridge.mjs', () => {
  it('filters host mcp.json to whitelisted HTTP web/GitHub servers and excludes blocked/stdio servers', () => {
    const agentDir = makeTempDir('agy-pi-mcp-cfg-');
    writeFileSync(
      join(agentDir, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          exa_web_search: { url: 'https://mcp.example.com/exa', headers: { Authorization: 'Bearer ${TEST_KEY}' } },
          github_docs: { url: 'https://api.githubcopilot.com/mcp', deferred: true },
          zhipu_reader: { url: 'https://mcp.example.com/reader' },
          zhipu_zread: { url: 'https://mcp.example.com/zread' },
          magpie: { url: 'http://127.0.0.1:3425/mcp' },
          playwright: { url: 'http://127.0.0.1:9999/mcp' },
          'chrome-devtools': { url: 'http://127.0.0.1:9222/mcp' },
          local_stdio: { command: 'npx', args: ['some-mcp'] },
          unrelated_http: { url: 'https://internal.example.com/rpc' },
        },
      }),
      'utf8'
    );

    const servers = discoverHostMcpServers({ sourceAgentDir: agentDir });
    const names = servers.map((s) => s.name).sort();
    assert.deepEqual(names, ['exa_web_search', 'github_docs', 'zhipu_reader', 'zhipu_zread']);
    assert.equal(servers.find((s) => s.name === 'github_docs').deferred, true);
  });

  it('expands ${ENV} and !command headers on host', () => {
    const envVal = expandHeaderValue('Bearer ${MY_TOKEN}', {
      env: { MY_TOKEN: 'tok_123' },
    });
    assert.equal(envVal, 'Bearer tok_123');

    const cmdVal = expandHeaderValue('!printf "Bearer cmd_tok_456"');
    assert.equal(cmdVal, 'Bearer cmd_tok_456');
  });

  it('proxies HTTP MCP requests with per-run bridge token and hides upstream credentials from worker mcp.json', async () => {
    let seenAuth = null;
    let seenBody = null;

    const upstream = http.createServer(async (req, res) => {
      seenAuth = req.headers.authorization || null;
      const chunks = [];
      for await (const c of req) chunks.push(c);
      seenBody = Buffer.concat(chunks).toString('utf8');
      res.writeHead(200, {
        'content-type': 'application/json',
        'mcp-session-id': 'sess-42',
      });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } }));
    });

    await new Promise((resolveListen) => upstream.listen(0, '127.0.0.1', resolveListen));
    const upstreamPort = upstream.address().port;

    const bridge = await startMcpBridge({
      servers: [
        {
          name: 'web_test',
          url: `http://127.0.0.1:${upstreamPort}/rpc`,
          headers: { Authorization: '!printf "Bearer secret_upstream_999"' },
        },
      ],
    });

    try {
      // Worker mcp.json must NOT contain upstream secret
      const cfgStr = JSON.stringify(bridge.mcpConfig);
      assert.ok(!cfgStr.includes('secret_upstream_999'));
      assert.ok(cfgStr.includes(bridge.bridgeToken));

      const bridgeUrl = bridge.mcpConfig.mcpServers.web_test.url;

      // Reject missing token
      const unauthRes = await fetch(bridgeUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(unauthRes.status, 403);

      // Accept valid bridge token and inject upstream Authorization header
      const okRes = await fetch(bridgeUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-agy-pi-bridge-token': bridge.bridgeToken,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      assert.equal(okRes.status, 200);
      assert.equal(okRes.headers.get('mcp-session-id'), 'sess-42');
      const json = await okRes.json();
      assert.equal(json.result.ok, true);
      assert.equal(seenAuth, 'Bearer secret_upstream_999');
      assert.ok(seenBody.includes('"method":"ping"'));
    } finally {
      await bridge.close();
      await new Promise((resolveClose) => upstream.close(resolveClose));
    }
  });
});
