// fork: egress-proxy-ssrf — fork-only. Under egress delegation an engine session keeps its browser
// identity and goes through the operator's proxy, instead of dropping to a plain request.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetConfig } from '../../../src/config.js';
import { egressProxyDispatcher, egressMode, type EgressMode } from '../../../src/fetch/egress-proxy.js';
import { installProxyDispatcher, resetProxyDispatcher } from '../../../src/fetch/proxy-dispatcher.js';
import { EngineSession, _resetEngineTransports, getEngineTransport } from '../../../src/fetch/tls-session.js';
import { TlsTierUnavailableError, _setTlsBackendForTests, loadBackend } from '../../../src/fetch/tls-tier.js';
import { makeFakeBackend } from '../../helpers/fake-tls-session.js';
import { FakeForwardProxy } from '../helpers/fake-forward-proxy.js';

const SEARCH = 'https://engine.test/search?q=x';
const HOME = 'https://engine.test/';
const PROXY = 'http://127.0.0.1:9';

async function nativeInstalled(): Promise<boolean> {
  try {
    await loadBackend();
    return true;
  } catch (err) {
    if (err instanceof TlsTierUnavailableError) return false;
    throw err;
  }
}
const native = await nativeInstalled();

type Delegated = Extract<EgressMode, { kind: 'delegated' }>;

let dataDir: string;

function delegate(proxyUrl: string, extra: Record<string, string> = {}): void {
  const env = { USE_PROXY: 'true', PROXY_URL: proxyUrl, WIGOLO_EGRESS_PROXY_ENFORCES_SSRF: '1', ...extra };
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  resetConfig();
  installProxyDispatcher();
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'wigolo-tls-egress-'));
  vi.stubEnv('WIGOLO_DATA_DIR', dataDir);
  resetConfig();
  _resetEngineTransports();
});

afterEach(() => {
  resetProxyDispatcher();
  _setTlsBackendForTests(null);
  _resetEngineTransports();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetConfig();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('EngineSession under egress delegation', () => {
  it('keeps the browser session and mints it on the delegated proxy', async () => {
    delegate(PROXY);
    const fake = makeFakeBackend();
    _setTlsBackendForTests(fake.backend);
    const plain = vi.fn(async () => new Response('plain'));
    vi.stubGlobal('fetch', plain);

    const r = await new EngineSession({ engine: 'eng', browser: 'chrome_142', warmupUrl: HOME }).fetch(SEARCH);

    expect(r.transport).toBe('session');
    expect(fake.proxies).toEqual([PROXY]);
    expect(fake.calls.map((c) => c.url)).toEqual([HOME, SEARCH]);
    expect(plain).not.toHaveBeenCalled();
    expect(getEngineTransport('eng')).toBe('session');
  });

  it('uses the proxy for a host NO_PROXY names, as every delegated hop does', async () => {
    delegate(PROXY, { NO_PROXY: 'engine.test' });
    const fake = makeFakeBackend();
    _setTlsBackendForTests(fake.backend);

    await new EngineSession({ engine: 'eng', browser: 'chrome_142' }).fetch(SEARCH);

    expect(fake.proxies).toEqual([PROXY]);
  });

  it('warms the session at server start', async () => {
    delegate(PROXY);
    const fake = makeFakeBackend();
    _setTlsBackendForTests(fake.backend);

    expect(await new EngineSession({ engine: 'eng', browser: 'chrome_142', warmupUrl: HOME }).warm()).toBe(true);
    expect(fake.calls.map((c) => c.url)).toEqual([HOME]);
  });

  it('the plain fallback goes through the delegated proxy too, NO_PROXY hosts included', async () => {
    delegate(PROXY, { NO_PROXY: 'engine.test' });
    const fake = makeFakeBackend();
    _setTlsBackendForTests({ fetch: fake.backend.fetch });
    const plain = vi.fn(async (_url: string, _init?: { dispatcher?: unknown }) => new Response('plain'));
    vi.stubGlobal('fetch', plain);

    const r = await new EngineSession({ engine: 'eng', browser: 'chrome_142' }).fetch(SEARCH);

    expect(r.transport).toBe('plain');
    expect(getEngineTransport('eng')).toBe('degraded');
    expect(plain.mock.calls[0][1]?.dispatcher).toBe(egressProxyDispatcher(egressMode() as Delegated));
  });

  it.each([
    ['USE_PROXY missing', { USE_PROXY: 'false' }],
    ['a headful browser, engine host in NO_PROXY', { WIGOLO_BROWSER_HEADFUL: 'true', NO_PROXY: 'engine.test' }],
  ])('refuses every request when delegation is misconfigured: %s', async (_name, extra) => {
    delegate(PROXY, extra);
    expect(egressMode().kind).toBe('misconfigured');
    const fake = makeFakeBackend();
    _setTlsBackendForTests(fake.backend);
    const plain = vi.fn(async () => new Response('plain'));
    vi.stubGlobal('fetch', plain);
    const s = new EngineSession({ engine: 'eng', browser: 'chrome_142', warmupUrl: HOME });

    await expect(s.fetch(SEARCH)).rejects.toThrow('refusing to fetch');
    expect(await s.warm()).toBe(false);
    expect(fake.createSession).not.toHaveBeenCalled();
    expect(plain).not.toHaveBeenCalled();
  });

  it('a mint error never carries the proxy credentials', async () => {
    delegate('http://user:hunter2@127.0.0.1:9');
    const fake = makeFakeBackend();
    _setTlsBackendForTests({
      fetch: fake.backend.fetch,
      createSession: async (o) => {
        throw new Error(`Failed to create proxy ${o.proxy}`);
      },
    });

    const err = await new EngineSession({ engine: 'eng', browser: 'chrome_142' }).fetch(SEARCH).catch((e: Error) => e);

    expect(String(err)).toContain('could not open an engine session');
    expect(`${String(err)} ${(err as Error).stack} ${String((err as Error).cause)}`).not.toContain('hunter2');
  });

  it('sets no proxy on a session outside delegation', async () => {
    const fake = makeFakeBackend();
    _setTlsBackendForTests(fake.backend);

    await new EngineSession({ engine: 'eng', browser: 'chrome_142' }).fetch(SEARCH);

    expect(fake.proxies).toEqual([undefined]);
  });

  it.skipIf(!native)('native module: no hop goes direct, redirects and NO_PROXY hosts included', async () => {
    let direct = 0;
    const target: Server = createServer((_q, res) => {
      direct++;
      res.end('direct');
    });
    await new Promise<void>((res) => target.listen(0, '127.0.0.1', () => res()));
    const base = `http://127.0.0.1:${(target.address() as AddressInfo).port}`;
    const proxy = await new FakeForwardProxy().start();
    proxy.answer = (hit) =>
      hit.target.endsWith('/start')
        ? { status: 302, headers: { location: `${base}/landed` } }
        : { status: 200, body: 'via-proxy' };
    try {
      delegate(`http://127.0.0.1:${proxy.port}`, { NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' });
      const s = new EngineSession({ engine: 'eng', browser: 'chrome_142', warmupUrl: `${base}/` });

      const r = await s.fetch(`${base}/start`);
      await s.discard();

      expect(r.text).toBe('via-proxy');
      expect(r.transport).toBe('session');
      expect(proxy.hits.map((h) => new URL(h.target).pathname)).toEqual(['/', '/start', '/landed']);
      expect(direct).toBe(0);
    } finally {
      await proxy.stop();
      await new Promise<void>((res) => target.close(() => res()));
    }
  });
});
