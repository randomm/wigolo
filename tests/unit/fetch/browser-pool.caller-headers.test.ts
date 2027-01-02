// fork: end to end through BrowserPool.fetchWithBrowser with real Chromium and two 127.0.0.1 servers.
// The caller header must reach the asked origin and never the other origin after a redirect.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrowserPool, readDownloadBuffer } from '../../../src/fetch/browser-pool.js';
import { resetConfig } from '../../../src/config.js';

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
});

describe('readDownloadBuffer size cap', () => {
  it('refuses a downloaded file above the response size limit without reading it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wigolo-dl-cap-'));
    const path = join(dir, 'big.pdf');
    writeFileSync(path, Buffer.alloc(4096, 1));
    process.env.WIGOLO_MAX_RESPONSE_BYTES = '1024';
    resetConfig();
    try {
      const download = { path: async () => path } as unknown as import('playwright').Download;
      expect(await readDownloadBuffer(download, 'http://127.0.0.1/x.pdf')).toBeNull();
    } finally {
      delete process.env.WIGOLO_MAX_RESPONSE_BYTES;
      resetConfig();
    }
  });

  it('still reads a download within the limit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wigolo-dl-ok-'));
    const path = join(dir, 'small.pdf');
    writeFileSync(path, Buffer.from('%PDF-1.4 small'));
    const download = { path: async () => path } as unknown as import('playwright').Download;
    expect((await readDownloadBuffer(download, 'http://127.0.0.1/x.pdf'))?.toString()).toBe('%PDF-1.4 small');
  });
});
