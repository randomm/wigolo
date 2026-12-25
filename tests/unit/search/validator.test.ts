import { describe, it, expect, beforeEach, afterEach, afterAll, beforeAll, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { validateLinks } from '../../../src/search/validator.js';
import { resetConfig } from '../../../src/config.js';
import { EGRESS_DELEGATION_ENV, __resetEgressForTests } from '../../../src/fetch/egress-proxy.js';

const lookup = vi.hoisted(() =>
  vi.fn((
    hostname: string,
    _options: unknown,
    callback: (err: NodeJS.ErrnoException | null, addresses: { address: string; family: number }[]) => void,
  ) => {
    const address = hostname === 'private.example' ? '10.0.0.5' : '93.184.216.34';
    callback(null, [{ address, family: 4 }]);
  }),
);

vi.mock('node:dns', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:dns')>();
  return { ...actual, default: { ...actual, lookup }, lookup };
});

describe('validateLinks', () => {
  let server: Server;
  let port: number;
  const originalEnv = process.env;

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === '/ok') { res.writeHead(200); res.end(); }
      else if (req.url === '/not-found') { res.writeHead(404); res.end(); }
      else if (req.url === '/error') { res.writeHead(500); res.end(); }
      else if (req.url === '/slow') { /* never respond — test timeout */ }
      else { res.writeHead(200); res.end(); }
    });
    await new Promise<void>(resolve => {
      server.listen(0, () => {
        port = (server.address() as { port: number }).port;
        resolve();
      });
    });
  });

  afterAll(() => { server.close(); });

  beforeEach(() => {
    process.env = { ...originalEnv, VALIDATE_LINKS: 'true', VALIDATE_TIMEOUT_MS: '1000', LOG_LEVEL: 'error' };
    delete process.env[EGRESS_DELEGATION_ENV];
    lookup.mockClear();
    resetConfig();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    process.env = originalEnv;
    resetConfig();
    await __resetEgressForTests();
  });

  it('connects to the address it checked, not to a second lookup', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await validateLinks([{ url: 'https://public.example/x' }]);
    const init = (fetchMock.mock.calls[0] as unknown as [string, { dispatcher?: unknown }])[1];
    expect(init.dispatcher).toBeDefined();
  });

  function redirectResponse(location: string): Response {
    return new Response(null, { status: 302, headers: { location } });
  }

  function enableDelegatedEgress(): void {
    process.env[EGRESS_DELEGATION_ENV] = '1';
    process.env.USE_PROXY = 'true';
    process.env.PROXY_URL = 'http://proxy.example:3128';
    resetConfig();
  }

  it('keeps valid URLs', async () => {
    const results = [{ url: `http://127.0.0.1:${port}/ok`, title: 'OK' }];
    const valid = await validateLinks(results);
    expect(valid).toHaveLength(1);
  });

  it('filters 404 URLs', async () => {
    const results = [
      { url: `http://127.0.0.1:${port}/ok`, title: 'OK' },
      { url: `http://127.0.0.1:${port}/not-found`, title: 'Missing' },
    ];
    const valid = await validateLinks(results);
    expect(valid).toHaveLength(1);
    expect(valid[0].title).toBe('OK');
  });

  it('filters 5xx URLs', async () => {
    const results = [{ url: `http://127.0.0.1:${port}/error`, title: 'Err' }];
    const valid = await validateLinks(results);
    expect(valid).toHaveLength(0);
  });

  it('filters URLs that time out', async () => {
    const results = [{ url: `http://127.0.0.1:${port}/slow`, title: 'Slow' }];
    const valid = await validateLinks(results);
    expect(valid).toHaveLength(0);
  });

  it('skips validation when VALIDATE_LINKS=false', async () => {
    process.env.VALIDATE_LINKS = 'false';
    resetConfig();
    const results = [{ url: `http://127.0.0.1:${port}/not-found`, title: 'Missing' }];
    const valid = await validateLinks(results);
    expect(valid).toHaveLength(1);
  });

  it('handles concurrent validation within batch limit', async () => {
    const results = Array.from({ length: 10 }, (_, i) => ({
      url: `http://127.0.0.1:${port}/ok?i=${i}`,
      title: `Result ${i}`,
    }));
    const valid = await validateLinks(results, { maxConcurrent: 3 });
    expect(valid).toHaveLength(10);
  });

  it('drops a metadata IP literal without calling fetch', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const valid = await validateLinks([{ url: 'http://169.254.169.254/' }]);

    expect(valid).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('drops a private RFC1918 literal without calling fetch', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const valid = await validateLinks([{ url: 'http://10.0.0.5/' }]);

    expect(valid).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.5/internal',
  ])('drops a public URL that redirects to %s without requesting the second hop', async (target) => {
    const fetchMock = vi.fn(async () => redirectResponse(target));
    vi.stubGlobal('fetch', fetchMock);

    const valid = await validateLinks([{ url: 'https://public.example/start' }]);

    expect(valid).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]?.redirect).toBe('manual');
  });

  it('drops a hostname resolving to a private address without calling fetch', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const valid = await validateLinks([{ url: 'http://private.example/' }]);

    expect(valid).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(lookup).toHaveBeenCalledWith('private.example', { all: true }, expect.any(Function));
  });

  it('keeps a normal redirect to a 200 and shares one timeout across hops', async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.endsWith('/start')) return redirectResponse('https://public.example/final');
      return new Response(null, { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const valid = await validateLinks([{ url: 'https://public.example/start' }]);

    expect(valid).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.every(([, init]) => init?.redirect === 'manual')).toBe(true);
    const firstSignal = fetchMock.mock.calls[0][1]?.signal;
    expect(firstSignal).toBeDefined();
    expect(fetchMock.mock.calls[1][1]?.signal).toBe(firstSignal);
  });

  it('drops a redirect loop', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/a')) return redirectResponse('http://127.0.0.1/b');
      return redirectResponse('http://127.0.0.1/a');
    });
    vi.stubGlobal('fetch', fetchMock);

    const valid = await validateLinks([{ url: 'http://127.0.0.1/a' }]);

    expect(valid).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('keeps a 3xx response without a Location header', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 302 }));
    vi.stubGlobal('fetch', fetchMock);

    const valid = await validateLinks([{ url: 'http://127.0.0.1/no-location' }]);

    expect(valid).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('uses the proxy dispatcher and skips local DNS in delegated egress mode', async () => {
    enableDelegatedEgress();
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const valid = await validateLinks([{ url: 'https://public.example/' }]);

    expect(valid).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0][1] as RequestInit & { dispatcher?: unknown };
    expect(init.dispatcher).toBeDefined();
    expect(lookup).not.toHaveBeenCalled();
  });

  it('refuses misconfigured delegated egress before DNS or fetch', async () => {
    process.env[EGRESS_DELEGATION_ENV] = '1';
    delete process.env.USE_PROXY;
    resetConfig();
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const valid = await validateLinks([{ url: 'https://public.example/' }]);

    expect(valid).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
  });
});
