import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetConfig } from '../../../src/config.js';
import { EGRESS_DELEGATION_ENV } from '../../../src/fetch/egress-proxy.js';
import { httpFetch, isCredentialHeader } from '../../../src/fetch/http-client.js';
import { _resetTlsBackend, _setTlsBackendForTests, tlsFetch } from '../../../src/fetch/tls-tier.js';

const originalEnv = process.env;

type Tier = 'http' | 'tls';
type Route = { status: number; location?: string };
type SeenHop = { url: string; headers: Record<string, string> | undefined };

function installTier(tier: Tier, routes: Record<string, Route>, seen: SeenHop[]): void {
  if (tier === 'http') {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      seen.push({ url, headers: init?.headers as Record<string, string> | undefined });
      const route = routes[url] ?? { status: 200 };
      return new Response(route.status === 200 ? 'ok' : null, {
        status: route.status,
        headers: {
          'content-type': 'text/html',
          ...(route.location ? { location: route.location } : {}),
        },
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    return;
  }

  _setTlsBackendForTests({
    fetch: async (url, init) => {
      seen.push({ url, headers: init?.headers });
      const route = routes[url] ?? { status: 200 };
      const headers = route.location
        ? { location: route.location }
        : { 'content-type': 'text/html' };
      return {
        status: route.status,
        url,
        headers: {
          entries: function* () {
            for (const [key, value] of Object.entries(headers)) yield [key, value];
          },
        },
        text: async () => (route.status === 200 ? 'ok' : ''),
      };
    },
  });
}

async function runTier(tier: Tier, url: string, headers: Record<string, string>): Promise<void> {
  if (tier === 'http') {
    await httpFetch(url, { headers });
  } else {
    await tlsFetch(url, { headers });
  }
}

beforeEach(() => {
  process.env = { ...originalEnv };
  delete process.env[EGRESS_DELEGATION_ENV];
  resetConfig();
  _setTlsBackendForTests(null);
  _resetTlsBackend();
});

afterEach(() => {
  vi.unstubAllGlobals();
  _setTlsBackendForTests(null);
  _resetTlsBackend();
  process.env = originalEnv;
  resetConfig();
});

describe.each(['http', 'tls'] as const)('%s redirect credential stripping', (tier) => {
  // fork: a caller header is for the origin the caller asked for; no other origin gets any of them.
  it('strips caller credentials and every other caller header cross-host', async () => {
    const start = 'http://127.0.0.1/start';
    const final = 'http://127.0.0.2/final';
    const seen: SeenHop[] = [];
    installTier(tier, { [start]: { status: 302, location: final } }, seen);
    const credentialNames = [
      'aUtHoRiZaTiOn',
      'X-API-Key',
      'Api-Key',
      'Proxy-Authorization',
      'X-Auth-Token',
      'X-Access-Token',
      'X-CSRF-Token',
      'X-Custom-Secret',
      'X-ApiKey',
      'X-Cookie-Data',
      'cOoKiE',
    ];
    const headers: Record<string, string> = {
      'aUtHoRiZaTiOn': 'Bearer credential',
      'X-API-Key': 'api-key',
      'Api-Key': 'api-key-2',
      'Proxy-Authorization': 'proxy-credential',
      'X-Auth-Token': 'auth-token',
      'X-Access-Token': 'access-token',
      'X-CSRF-Token': 'csrf-token',
      'X-Custom-Secret': 'secret',
      'X-ApiKey': 'apikey',
      'X-Cookie-Data': 'cookie',
      'cOoKiE': 'session=credential',
      'Accept-Language': 'en',
      'If-None-Match': 'etag',
      'If-Modified-Since': 'date',
    };

    await runTier(tier, start, headers);

    expect(seen).toHaveLength(2);
    expect(seen[0].headers?.['aUtHoRiZaTiOn']).toBe('Bearer credential');
    const finalHeaders = seen[1].headers ?? {};
    for (const name of credentialNames) expect(finalHeaders[name]).toBeUndefined();
    expect(finalHeaders['Accept-Language']).toBeUndefined();
    expect(finalHeaders['If-None-Match']).toBeUndefined();
    expect(finalHeaders['If-Modified-Since']).toBeUndefined();
  });

  it('keeps Authorization on a same-host redirect', async () => {
    const start = 'http://127.0.0.1/start';
    const next = 'http://127.0.0.1/next';
    const seen: SeenHop[] = [];
    installTier(tier, { [start]: { status: 302, location: next } }, seen);

    await runTier(tier, start, { Authorization: 'Bearer credential', Cookie: 'session=credential' });

    expect(seen).toHaveLength(2);
    expect(seen[1].headers?.Authorization).toBe('Bearer credential');
    expect(seen[1].headers?.Cookie).toBe('session=credential');
  });

  it('strips Authorization on an https to http downgrade', async () => {
    const start = 'https://127.0.0.1/start';
    const final = 'http://127.0.0.1/final';
    const seen: SeenHop[] = [];
    installTier(tier, { [start]: { status: 302, location: final } }, seen);

    await runTier(tier, start, { Authorization: 'Bearer credential' });

    expect(seen).toHaveLength(2);
    expect(seen[1].headers?.Authorization).toBeUndefined();
  });

  it('does not restore stripped headers when a later hop returns to the original host', async () => {
    const start = 'http://127.0.0.1/a';
    const middle = 'http://127.0.0.2/b';
    const final = 'http://127.0.0.1/final';
    const seen: SeenHop[] = [];
    installTier(tier, {
      [start]: { status: 302, location: middle },
      [middle]: { status: 302, location: final },
    }, seen);

    await runTier(tier, start, {
      Authorization: 'Bearer credential',
      'X-API-Key': 'api-key',
      'Accept-Language': 'en',
    });

    expect(seen).toHaveLength(3);
    expect(seen[2].headers?.Authorization).toBeUndefined();
    expect(seen[2].headers?.['X-API-Key']).toBeUndefined();
    expect(seen[2].headers?.['Accept-Language']).toBeUndefined();
  });

  it('strips Authorization when the port changes', async () => {
    const start = 'http://127.0.0.1:8080/start';
    const final = 'http://127.0.0.1:8081/final';
    const seen: SeenHop[] = [];
    installTier(tier, { [start]: { status: 302, location: final } }, seen);

    await runTier(tier, start, { Authorization: 'Bearer credential' });

    expect(seen).toHaveLength(2);
    expect(seen[1].headers?.Authorization).toBeUndefined();
  });

  it('keeps Authorization on a same-host scheme upgrade', async () => {
    const start = 'http://127.0.0.1/start';
    const final = 'https://127.0.0.1/final';
    const seen: SeenHop[] = [];
    installTier(tier, { [start]: { status: 302, location: final } }, seen);

    await runTier(tier, start, { Authorization: 'Bearer credential' });

    expect(seen).toHaveLength(2);
    expect(seen[1].headers?.Authorization).toBe('Bearer credential');
  });
});

it('forwards HTTP conditional headers across a cross-host redirect', async () => {
  const start = 'http://127.0.0.1/start';
  const final = 'http://127.0.0.2/final';
  const seen: SeenHop[] = [];
  installTier('http', { [start]: { status: 302, location: final } }, seen);

  await httpFetch(start, {
    headers: { Authorization: 'Bearer credential' },
    conditionalHeaders: { ifNoneMatch: 'etag', ifModifiedSince: 'date' },
  });

  expect(seen).toHaveLength(2);
  expect(seen[1].headers?.['If-None-Match']).toBe('etag');
  expect(seen[1].headers?.['If-Modified-Since']).toBe('date');
  expect(seen[1].headers?.Authorization).toBeUndefined();
});

// A challenge at the end of a redirect chain makes the TLS tier start over at the
// caller's own URL with another browser profile. That host is entitled to them.
it('sends the caller credentials to the original host again on a TLS profile retry', async () => {
  const start = 'http://127.0.0.1/start';
  const other = 'http://127.0.0.2/blocked';
  const seen: SeenHop[] = [];
  installTier('tls', { [start]: { status: 302, location: other }, [other]: { status: 403 } }, seen);

  await runTier('tls', start, { Authorization: 'Bearer credential' });

  const toStart = seen.filter((hop) => hop.url === start);
  expect(toStart.length).toBeGreaterThan(1);
  for (const hop of toStart) expect(hop.headers?.Authorization).toBe('Bearer credential');
  for (const hop of seen.filter((h) => h.url === other)) expect(hop.headers?.Authorization).toBeUndefined();
});

it.each([
  'Authorization', 'Proxy-Authorization', 'Cookie', 'X-API-Key', 'x_api_key', 'X-Auth', 'X-Session-Id', 'X-Access-Key',
  'Ocp-Apim-Subscription-Key', 'X-Password', 'Private-Token', 'X-Amz-Signature',
])('treats %s as a credential header', (name) => {
  expect(isCredentialHeader(name)).toBe(true);
});

it.each(['Accept', 'Accept-Language', 'User-Agent', 'Referer', 'If-None-Match', 'If-Modified-Since', 'Range'])(
  'keeps %s across redirects',
  (name) => {
    expect(isCredentialHeader(name)).toBe(false);
  },
);
