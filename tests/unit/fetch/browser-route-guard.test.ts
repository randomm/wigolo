// fork: real-Chromium checks for the browser tiers' per-request policy (CDP Fetch domain). Servers on
// 127.0.0.1 on different ports stand in for origins. Two cases need a "public" name: it is mapped to
// 127.0.0.1 by Chromium's host resolver and to a public address by the Node lookup used for Documents,
// so the page is treated as a public one while every byte stays on the machine.
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { chromium, type Browser, type Page } from 'playwright';
import { browserTargetRefusal, installBrowserRouteGuard } from '../../../src/fetch/browser-route-guard.js';

const dnsAnswers: Record<string, string> = { 'public.test': '93.184.216.34', 'frame.test': '93.184.216.34' };
vi.mock('node:dns', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:dns')>();
  const lookup = (host: string, opts: unknown, cb?: (...args: unknown[]) => void) => {
    const callback = typeof opts === 'function' ? (opts as (...a: unknown[]) => void) : cb!;
    const address = dnsAnswers[host];
    if (!address) return callback(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }), []);
    return callback(null, [{ address, family: 4 }]);
  };
  return { ...actual, lookup, default: { ...actual, lookup } };
});

interface Hit { url: string; header: string | undefined; names: string[] }

type Reply = { status: number; type?: string; body?: string; location?: string; gzip?: boolean };

function listen(route: (req: IncomingMessage) => Reply, hits: Hit[]): Promise<{ server: Server; port: number }> {
  return new Promise((resolve) => {
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      hits.push({
        url: req.url ?? '',
        header: req.headers['x-workspace'] as string | undefined,
        names: (req.rawHeaders ?? []).filter((_, i) => i % 2 === 0).map((n) => n.toLowerCase()),
      });
      const r = route(req);
      const headers: Record<string, string> = { 'Content-Type': r.type ?? 'text/html' };
      if (r.location) headers.Location = r.location;
      if (r.gzip) headers['Content-Encoding'] = 'gzip';
      res.writeHead(r.status, headers);
      res.end(r.gzip ? gzipSync(r.body ?? '') : r.body ?? '');
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as AddressInfo).port }));
  });
}

const PAGE = (body: string) => `<!doctype html><html><body><p>${body}</p></body></html>`;

describe('browser route guard on Chromium (CDP Fetch)', () => {
  let browser: Browser;
  let a: { server: Server; port: number };
  let b: { server: Server; port: number };
  const hitsA: Hit[] = [];
  const hitsB: Hit[] = [];

  beforeAll(async () => {
    b = await listen((req) => {
      if (req.url?.endsWith('.js')) return { status: 200, type: 'text/javascript', body: '/* b */' };
      return { status: 200, body: PAGE('b-landed') };
    }, hitsB);
    a = await listen((req) => {
      const url = req.url ?? '';
      if (url === '/cross') return { status: 302, location: `http://127.0.0.1:${b.port}/landing` };
      if (url === '/same') return { status: 302, location: `http://127.0.0.1:${a.port}/same-landing` };
      if (url === '/gz') return { status: 200, body: PAGE('compressed-ok'), gzip: true };
      if (url === '/doc.pdf') return { status: 200, type: 'application/pdf', body: '%PDF-1.4 guard-check' };
      if (url === '/scripted') return { status: 200, body: PAGE('scripted') + `<script src="http://127.0.0.1:${b.port}/cross.js"></script>` };
      if (url === '/sub-redirect') return { status: 200, body: PAGE('sub') + '<script src="/r.js"></script>' };
      if (url === '/r.js') return { status: 302, location: `http://127.0.0.1:${b.port}/x.js` };
      if (url === '/page') return { status: 200, body: PAGE('plain') };
      if (url === '/public-loop') return { status: 302, location: `http://127.0.0.1:${b.port}/loop` };
      if (url === '/public-sub') return { status: 200, body: PAGE('pub') + `<script src="http://public.test:${a.port}/r2.js"></script>` };
      if (url === '/r2.js') return { status: 302, location: `http://127.0.0.1:${b.port}/x2.js` };
      return { status: 200, body: PAGE('a-' + url) };
    }, hitsA);
    browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP public.test 127.0.0.1'] });
  });

  afterAll(async () => {
    await browser?.close().catch(() => {});
    a?.server.close();
    b?.server.close();
  });

  it('does not send the caller header to a cross-origin redirect target, and sends it on the asked origin', async () => {
    hitsA.length = 0;
    hitsB.length = 0;
    const askedUrl = `http://127.0.0.1:${a.port}/cross`;
    const page: Page = await browser.newPage();
    try {
      const guard = await installBrowserRouteGuard(page, askedUrl, { 'X-Workspace': 'acme' });
      expect(guard?.mode).toBe('cdp');
      await page.goto(askedUrl, { waitUntil: 'load', timeout: 15000 });
      expect(page.url()).toBe(`http://127.0.0.1:${b.port}/landing`);
      await guard?.dispose();
    } finally {
      await page.close();
    }
    expect(hitsB.filter((h) => h.url === '/landing').length).toBe(1);
    for (const h of hitsB) expect(h.header).toBeUndefined();
    expect(hitsA.filter((h) => h.url === '/cross').every((h) => h.header === 'acme')).toBe(true);
  });

  it('sends the caller header on a same-origin redirect', async () => {
    hitsA.length = 0;
    const askedUrl = `http://127.0.0.1:${a.port}/same`;
    const page: Page = await browser.newPage();
    try {
      const guard = await installBrowserRouteGuard(page, askedUrl, { 'X-Workspace': 'acme' });
      await page.goto(askedUrl, { waitUntil: 'load', timeout: 15000 });
      await guard?.dispose();
    } finally {
      await page.close();
    }
    const landing = hitsA.filter((h) => h.url === '/same-landing');
    expect(landing.length).toBe(1);
    expect(landing[0].header).toBe('acme');
  });

  it('sends one request per page, with the same header names in the same order as without the guard', async () => {
    const askedUrl = `http://127.0.0.1:${a.port}/page`;
    hitsA.length = 0;
    for (const guarded of [false, true]) {
      const page: Page = await browser.newPage();
      try {
        const guard = guarded ? await installBrowserRouteGuard(page, askedUrl) : null;
        await page.goto(askedUrl, { waitUntil: 'load', timeout: 15000 });
        await guard?.dispose();
      } finally {
        await page.close();
      }
    }
    const pageHits = hitsA.filter((h) => h.url === '/page');
    expect(pageHits.length).toBe(2);
    expect(pageHits[1].names).toEqual(pageHits[0].names);
  });

  it('control: a public-looking name loads its page when nothing is redirected', async () => {
    const askedUrl = `http://public.test:${a.port}/page`;
    const page: Page = await browser.newPage();
    try {
      const guard = await installBrowserRouteGuard(page, askedUrl);
      await page.goto(askedUrl, { waitUntil: 'load', timeout: 15000 });
      expect(await page.locator('p').first().textContent()).toBe('plain');
      await guard?.dispose();
    } finally {
      await page.close();
    }
  });

  it('a public-looking page cannot redirect a navigation to loopback', async () => {
    hitsA.length = 0;
    hitsB.length = 0;
    const askedUrl = `http://public.test:${a.port}/public-loop`;
    const page: Page = await browser.newPage();
    try {
      const guard = await installBrowserRouteGuard(page, askedUrl);
      await page.goto(askedUrl, { waitUntil: 'load', timeout: 15000 }).catch(() => undefined);
      await guard?.dispose();
    } finally {
      await page.close();
    }
    expect(hitsB.filter((h) => h.url === '/loop').length).toBe(0);
  });

  it('a public-looking page cannot load a loopback address through a subresource redirect', async () => {
    hitsB.length = 0;
    const askedUrl = `http://public.test:${a.port}/public-sub`;
    const page: Page = await browser.newPage();
    try {
      const guard = await installBrowserRouteGuard(page, askedUrl);
      await page.goto(askedUrl, { waitUntil: 'load', timeout: 15000 }).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 300));
      await guard?.dispose();
    } finally {
      await page.close();
    }
    expect(hitsB.filter((h) => h.url === '/x2.js').length).toBe(0);
  });

  it('refuses a subresource redirect to loopback on a public-looking page', async () => {
    hitsB.length = 0;
    const askedUrl = `http://public.test:${a.port}/sub-redirect`;
    const page: Page = await browser.newPage();
    try {
      const guard = await installBrowserRouteGuard(page, askedUrl);
      await page.goto(askedUrl, { waitUntil: 'load', timeout: 15000 });
      await new Promise((r) => setTimeout(r, 300));
      // Control: the public-looking page itself loaded, so the refusal above is not a dead page.
      expect(await page.locator('p').first().textContent()).toBe('sub');
      await guard?.dispose();
    } finally {
      await page.close();
    }
    expect(hitsB.filter((h) => h.url === '/x.js').length).toBe(0);
  });

  it('renders a gzip-compressed navigation', async () => {
    const askedUrl = `http://127.0.0.1:${a.port}/gz`;
    const page: Page = await browser.newPage();
    try {
      const guard = await installBrowserRouteGuard(page, askedUrl);
      await page.goto(askedUrl, { waitUntil: 'load', timeout: 15000 });
      expect(await page.locator('p').first().textContent()).toBe('compressed-ok');
      await guard?.dispose();
    } finally {
      await page.close();
    }
  });

  it('keeps a PDF navigation a download', async () => {
    const askedUrl = `http://127.0.0.1:${a.port}/doc.pdf`;
    const page: Page = await browser.newPage();
    let downloaded = false;
    page.on('download', () => { downloaded = true; });
    try {
      const guard = await installBrowserRouteGuard(page, askedUrl);
      await page.goto(askedUrl, { waitUntil: 'load', timeout: 15000 }).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 300));
      expect(downloaded).toBe(true);
      await guard?.dispose();
    } finally {
      await page.close();
    }
  });
});

describe('browser route guard: iframes and a proxy with credentials (real Chromium)', () => {
  // Runs the same page with and without the guard. The unguarded run is the control: the frame's
  // redirect must really reach loopback there, or the guarded run proves nothing.
  async function runFrameCase(guarded: boolean): Promise<{ targetHits: number; top: string | null }> {
    const targetHits: Hit[] = [];
    const target = await listen(() => ({ status: 200, body: PAGE('target') }), targetHits);
    const frameSrv = await listen((req) => {
      if (req.url === '/go') return { status: 302, location: `http://127.0.0.1:${target.port}/hit` };
      return { status: 200, body: PAGE('frame') };
    }, []);
    const top = await listen(() => ({ status: 200, body: PAGE('top') + `<iframe src="http://frame.test:${frameSrv.port}/go"></iframe>` }), []);
    const browser = await chromium.launch({
      headless: true,
      args: ['--site-per-process', '--host-resolver-rules=MAP frame.test 127.0.0.1, MAP public.test 127.0.0.1'],
    });
    const page: Page = await browser.newPage();
    let topText: string | null = null;
    try {
      const askedUrl = `http://public.test:${top.port}/`;
      const guard = guarded ? await installBrowserRouteGuard(page, askedUrl) : null;
      await page.goto(askedUrl, { waitUntil: 'load', timeout: 15000 });
      await new Promise((r) => setTimeout(r, 800));
      topText = await page.locator('p').first().textContent();
      await guard?.dispose();
    } finally {
      await page.close();
      await browser.close();
      target.server.close();
      frameSrv.server.close();
      top.server.close();
    }
    return { targetHits: targetHits.filter((h) => h.url === '/hit').length, top: topText };
  }

  it('control: without the guard, a cross-origin iframe redirect reaches loopback', async () => {
    const out = await runFrameCase(false);
    expect(out.top).toBe('top');
    expect(out.targetHits).toBe(1);
  }, 60000);

  it('refuses a cross-origin (out-of-process) iframe document that redirects to loopback', async () => {
    const out = await runFrameCase(true);
    expect(out.top).toBe('top');
    expect(out.targetHits).toBe(0);
  }, 60000);

  it('a proxy with credentials still serves the page through the guard', async () => {
    const proxy = createServer((req, res) => {
      if (req.headers['proxy-authorization'] !== `Basic ${Buffer.from('user:pass').toString('base64')}`) {
        res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="t"' });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(PAGE('via-proxy'));
    });
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', () => r()));
    const proxyPort = (proxy.address() as AddressInfo).port;
    const browser = await chromium.launch({
      headless: true,
      proxy: { server: `http://127.0.0.1:${proxyPort}`, username: 'user', password: 'pass' },
    });
    const page: Page = await browser.newPage();
    try {
      const askedUrl = 'http://public.test/';
      const guard = await installBrowserRouteGuard(page, askedUrl, { 'X-Workspace': 'acme' }, { username: 'user', password: 'pass' });
      await page.goto(askedUrl, { waitUntil: 'load', timeout: 15000 });
      expect(await page.locator('p').first().textContent()).toBe('via-proxy');
      await guard?.dispose();
    } finally {
      await page.close();
      await browser.close();
      proxy.close();
    }
  });
});

// Policy and cleanup through the real handler, with a fake CDP session: no browser, no network.
describe('browser route guard: handler decisions (fake CDP session)', () => {
  function fakePage(sendLog: Array<{ method: string; params: Record<string, unknown> }>) {
    const listeners: Array<(ev: unknown) => void> = [];
    const session = {
      send: async (method: string, params: Record<string, unknown> = {}) => {
        sendLog.push({ method, params });
        return {};
      },
      on: (_e: string, l: (ev: unknown) => void) => { listeners.push(l); },
      off: (_e: string, l: (ev: unknown) => void) => { const i = listeners.indexOf(l); if (i >= 0) listeners.splice(i, 1); },
      detach: async () => { sendLog.push({ method: 'detach', params: {} }); },
    };
    const page = { context: () => ({ newCDPSession: async () => session }) } as unknown as Page;
    return { page, emit: (ev: unknown) => listeners.forEach((l) => l(ev)), listeners };
  }
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it('fails a public-page Document redirect to loopback and continues nothing', async () => {
    const log: Array<{ method: string; params: Record<string, unknown> }> = [];
    const { page, emit } = fakePage(log);
    const guard = await installBrowserRouteGuard(page, 'http://93.184.216.34/start');
    expect(guard?.mode).toBe('cdp');
    emit({ requestId: 'r1', request: { url: 'http://127.0.0.1:9/secret', headers: {} }, resourceType: 'Document' });
    await flush();
    expect(log.find((l) => l.method === 'Fetch.failRequest')?.params).toEqual({ requestId: 'r1', errorReason: 'BlockedByClient' });
    expect(log.some((l) => l.method === 'Fetch.continueRequest' && l.params.requestId === 'r1')).toBe(false);
  });

  it('fails a subresource to a private literal', async () => {
    const log: Array<{ method: string; params: Record<string, unknown> }> = [];
    const { page, emit } = fakePage(log);
    await installBrowserRouteGuard(page, 'http://93.184.216.34/');
    emit({ requestId: 'r2', request: { url: 'http://10.0.0.5/x.js', headers: {} }, resourceType: 'Script' });
    await flush();
    expect(log.find((l) => l.method === 'Fetch.failRequest')?.params.requestId).toBe('r2');
  });

  it('merges caller headers into a same-origin request and strips them from another origin', async () => {
    const log: Array<{ method: string; params: Record<string, unknown> }> = [];
    const { page, emit } = fakePage(log);
    await installBrowserRouteGuard(page, 'http://93.184.216.34/', { 'X-Workspace': 'acme' });
    emit({ requestId: 's', request: { url: 'http://93.184.216.34/api', headers: { accept: '*/*' } }, resourceType: 'XHR' });
    emit({ requestId: 'o', request: { url: 'http://93.184.216.35/cdn.js', headers: { accept: '*/*', 'x-workspace': 'acme' } }, resourceType: 'Script' });
    emit({ requestId: 'n', request: { url: 'http://93.184.216.35/plain.js', headers: { accept: '*/*' } }, resourceType: 'Script' });
    await flush();
    const byId = (id: string) => log.find((l) => l.method === 'Fetch.continueRequest' && l.params.requestId === id)?.params;
    expect(byId('s')?.headers).toEqual([{ name: 'accept', value: '*/*' }, { name: 'X-Workspace', value: 'acme' }]);
    expect(byId('o')?.headers).toEqual([{ name: 'accept', value: '*/*' }]);
    expect(byId('n')).toEqual({ requestId: 'n' });
  });

  it('detaches and stops handling on dispose', async () => {
    const log: Array<{ method: string; params: Record<string, unknown> }> = [];
    const { page, listeners } = fakePage(log);
    const guard = await installBrowserRouteGuard(page, 'http://93.184.216.34/');
    expect(listeners.length).toBeGreaterThan(0);
    await guard?.dispose();
    expect(listeners.length).toBe(0);
    expect(log.map((l) => l.method)).toContain('detach');
  });

  it('returns null for a page with no context, so fakes proceed as before', async () => {
    expect(await installBrowserRouteGuard({} as unknown as Page, 'http://93.184.216.34/')).toBeNull();
  });
});

describe('browserTargetRefusal for a page on loopback', () => {
  it('lets it load a part from a private address, but not navigate there', async () => {
    expect(await browserTargetRefusal('http://10.0.0.5/a.js', 'subresource', 'http://localhost:3000/', false)).toBeNull();
    expect(await browserTargetRefusal('http://10.0.0.5/', 'navigation target', 'http://localhost:3000/', true)).toMatch(/private/i);
  });
});
