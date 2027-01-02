// fork: end to end through BrowserPool.fetchWithBrowser with real Chromium and two 127.0.0.1 servers.
// The caller header must reach the asked origin and never the other origin after a redirect.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ownBrowserProcesses, requireBrowser } from '../browser-process.js';
import { BrowserPool } from '../../../src/fetch/browser-pool.js';
import { fetchWithPlaywright, closeDaemonBrowser } from '../../../src/fetch/playwright-tier.js';

ownBrowserProcesses();
beforeEach(requireBrowser);

function listen(handler: (url: string, header: string | undefined) => { status: number; type: string; body: string; location?: string }, seen: Array<{ url: string; header: string | undefined }>): Promise<{ server: Server; port: number }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const header = req.headers['x-workspace'] as string | undefined;
      seen.push({ url: req.url ?? '', header });
      const r = handler(req.url ?? '', header);
      res.writeHead(r.status, { 'Content-Type': r.type, ...(r.location ? { Location: r.location } : {}) });
      res.end(r.body);
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as AddressInfo).port }));
  });
}

describe('BrowserPool caller headers', () => {
  const seenA: Array<{ url: string; header: string | undefined }> = [];
  const seenB: Array<{ url: string; header: string | undefined }> = [];
  let a: { server: Server; port: number };
  let b: { server: Server; port: number };
  let pool: BrowserPool | null = null;

  beforeAll(async () => {
    b = await listen(() => ({ status: 200, type: 'text/html', body: '<!doctype html><html><body><p>landed-b</p></body></html>' }), seenB);
    a = await listen((url) => {
      if (url === '/start') return { status: 302, type: 'text/plain', body: '', location: `http://127.0.0.1:${b.port}/landing` };
      return { status: 200, type: 'text/html', body: '<!doctype html><html><body><p>a</p></body></html>' };
    }, seenA);
  });

  afterAll(async () => {
    await pool?.shutdown().catch(() => {});
    a?.server.close();
    b?.server.close();
  });

  it('sends the caller header to the asked origin only, not to the redirect target', async () => {
    pool = new BrowserPool();
    const result = await pool.fetchWithBrowser(`http://127.0.0.1:${a.port}/start`, {
      headers: { 'X-Workspace': 'acme' },
      timeoutMs: 20000,
    });
    expect(result.html).toContain('landed-b');
    expect(seenA.some((s) => s.url === '/start' && s.header === 'acme')).toBe(true);
    const landing = seenB.filter((s) => s.url === '/landing');
    expect(landing.length).toBeGreaterThan(0);
    for (const s of landing) expect(s.header).toBeUndefined();
  }, 30000);

  it('the daemon browser loads a loopback page the caller asked for', async () => {
    try {
      const out = await fetchWithPlaywright(`http://127.0.0.1:${b.port}/`, { timeoutMs: 20000 });
      expect(out.text).toContain('landed-b');
    } finally {
      await closeDaemonBrowser().catch(() => {});
    }
  }, 30000);
});
