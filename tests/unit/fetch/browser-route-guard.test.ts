// fork: what the request policy decides, with a fake DevTools session. The real-browser checks are in
// tests/integration/fetch/browser-route-guard.test.ts.
import { describe, it, expect } from 'vitest';
import type { Page } from 'playwright';
import { browserTargetRefusal, installBrowserRouteGuard } from '../../../src/fetch/browser-route-guard.js';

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

describe('browsers without CDP', () => {
  const noCdp = (name: string, routes: unknown[] = []) => ({
    context: () => ({
      newCDPSession: () => Promise.reject(new Error('no CDP')),
      browser: () => ({ browserType: () => ({ name: () => name }) }),
    }),
    route: async (_p: string, h: unknown) => { routes.push(h); },
    unroute: async () => {},
  }) as unknown as Page;

  it('never loads a Chromium page unguarded', async () => {
    await expect(installBrowserRouteGuard(noCdp('chromium'), 'http://93.184.216.34/')).rejects.toThrow('no CDP');
  });

  it('refuses caller headers on Firefox', async () => {
    await expect(installBrowserRouteGuard(noCdp('firefox'), 'http://93.184.216.34/', { 'X-Key': 'v' })).rejects.toThrow(/chromium/);
  });

  it('aborts a request to loopback on Firefox and lets others through', async () => {
    const routes: Array<(r: unknown, q: unknown) => Promise<void>> = [];
    await installBrowserRouteGuard(noCdp('firefox', routes), 'http://93.184.216.34/');
    const run = async (url: string) => {
      const calls: string[] = [];
      await routes[0](
        { abort: async () => { calls.push('abort'); }, fallback: async () => { calls.push('fallback'); } },
        { url: () => url, isNavigationRequest: () => false },
      );
      return calls;
    };
    expect(await run('http://127.0.0.1/x')).toEqual(['abort']);
    expect(await run('http://93.184.216.34/x')).toEqual(['fallback']);
  });
});
