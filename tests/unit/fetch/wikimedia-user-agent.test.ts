import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetConfig } from '../../../src/config.js';
import { httpFetch } from '../../../src/fetch/http-client.js';

// The hosts below are never looked up or contacted.
vi.mock('node:dns', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:dns')>();
  const lookup = (
    _host: string,
    _options: unknown,
    callback: (err: null, addresses: { address: string; family: number }[]) => void,
  ) => callback(null, [{ address: '93.184.216.34', family: 4 }]);
  return { ...actual, default: { ...actual, lookup }, lookup };
});

// Wikimedia refuses a browser's name from an automated client with a 429 and
// points to its robot policy, which asks clients to say who they are.
describe('User-Agent on Wikimedia sites', () => {
  const env = process.env;
  let agents: Array<string | null>;

  beforeEach(() => {
    process.env = { ...env };
    delete process.env.USER_AGENT;
    resetConfig();
    agents = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      agents.push(new Headers(init.headers).get('user-agent'));
      return new Response('<html><body>ok</body></html>', { headers: { 'content-type': 'text/html' } });
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    process.env = env;
    resetConfig();
  });

  it.each(['https://en.wikipedia.org/wiki/A', 'https://commons.wikimedia.org/wiki/A', 'https://www.wikidata.org/wiki/Q1'])(
    'names wigolo to %s',
    async (url) => {
      await httpFetch(url);
      expect(agents).toHaveLength(1);
      expect(agents[0]).toMatch(/^wigolo\//);
    },
  );

  it.each(['https://example.com/', 'https://notwikipedia.org/', 'https://wikipedia.org.example.com/'])(
    'is unchanged for %s',
    async (url) => {
      await httpFetch(url);
      expect(agents[0]).toMatch(/^Mozilla\//);
    },
  );
});
