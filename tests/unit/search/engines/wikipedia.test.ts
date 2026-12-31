import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { WikipediaEngine } from '../../../../src/search/engines/wikipedia.js';
import { getGeneralEngines, _resetGeneralEnginesForTest } from '../../../../src/search/core/verticals/general.js';
import { resetBreakers, ThrottledError } from '../../../../src/search/core/engine-base.js';

const hit = (title: string, snippet = '') => ({ ns: 0, title, snippet });
const body = (...search: unknown[]) => ({ batchcomplete: true, query: { search } });

describe('WikipediaEngine', () => {
  const engine = new WikipediaEngine();
  let asked: URL[];
  let reply: unknown;
  let userAgent: string | undefined;

  beforeEach(() => {
    asked = [];
    reply = body(hit('Heat pump', 'A <span class="searchmatch">heat</span> pump'));
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: { headers: Record<string, string> }) => {
      asked.push(new URL(url));
      userAgent = init.headers['User-Agent'];
      return new Response(JSON.stringify(reply));
    }));
  });
  afterEach(() => vi.unstubAllGlobals());

  const sent = async (query: string, options = {}): Promise<string | null> => {
    asked = [];
    await engine.search(query, options);
    return asked[0]?.searchParams.get('srsearch') ?? null;
  };

  it('has name set to wikipedia', () => {
    expect(engine.name).toBe('wikipedia');
  });

  it('asks the full-text search, so a sentence finds articles', async () => {
    const results = await engine.search('why does a heat pump lose efficiency in winter', { maxResults: 7 });
    expect(asked).toHaveLength(1);
    expect(asked[0].origin + asked[0].pathname).toBe('https://en.wikipedia.org/w/api.php');
    expect(Object.fromEntries(asked[0].searchParams)).toMatchObject({
      action: 'query', list: 'search', format: 'json', srnamespace: '0', srlimit: '7',
      srsearch: 'why does a heat pump lose efficiency in winter',
    });
    expect(userAgent).toMatch(/^wigolo\/.*https:\/\/github\.com\//);
    expect(results).toEqual([{
      title: 'Heat pump', url: 'https://en.wikipedia.org/wiki/Heat_pump', snippet: 'A heat pump',
      relevance_score: 1, engine: 'wikipedia',
    }]);
  });

  it('strips highlighting before it decodes entities', () => {
    const [r] = engine.parseResults(
      body(hit('A', 'The <span class="searchmatch">C&amp;C</span> &quot;x&quot; isn&#039;t &lt;b&gt; &amp;lt; 5&nbsp;km &#x2013; end')), 10);
    expect(r.snippet).toBe('The C&C "x" isn\'t <b> &lt; 5 km – end');
  });

  it('cleans a hostile snippet in linear time', () => {
    for (const part of ['<', '&', '&#', '< ', '&a']) {
      const start = performance.now();
      engine.parseResults(body(hit('A', part.repeat(200_000))), 10);
      expect(performance.now() - start).toBeLessThan(1_000);
    }
  });

  it.each([
    ['Next.js', 'Next.js'],
    ['Mercury (planet)', 'Mercury_(planet)'],
    ['C++', 'C%2B%2B'],
    ['AC/DC', 'AC/DC'],
    ['What Is Life?', 'What_Is_Life%3F'],
    ["Schrödinger's cat", 'Schr%C3%B6dinger%27s_cat'],
    ['Star Trek: Picard', 'Star_Trek:_Picard'],
    ['100% (song)', '100%25_(song)'],
  ])('builds the article address of %s', (title, path) => {
    expect(engine.parseResults(body(hit(title)), 10)[0].url).toBe(`https://en.wikipedia.org/wiki/${path}`);
  });

  it('ranks in order, respects maxResults and skips rows without a title', () => {
    const results = engine.parseResults(body(hit('A'), hit(''), hit('C'), hit('D')), 3);
    expect(results.map((r) => r.title)).toEqual(['A', 'C']);
    expect(results[0].relevance_score).toBeGreaterThan(results[1].relevance_score);
  });

  it('returns empty array on malformed body', () => {
    for (const bad of [null, {}, [], ['q'], { query: {} }, { query: { search: 'x' } }]) {
      expect(engine.parseResults(bad, 10)).toEqual([]);
    }
  });

  it('an API error in a 200 answer is a failure, not an empty answer', async () => {
    reply = { error: { code: 'ratelimited', info: 'Too many requests' } };
    await expect(engine.search('heat pump')).rejects.toThrow(/ratelimited/);
  });

  describe('operators', () => {
    it('asks nothing when the search is limited to other sites or excludes Wikipedia', async () => {
      expect(await engine.search('heat pump site:docs.example.com')).toEqual([]);
      expect(await engine.search('heat pump (site:a.example OR site:b.example)')).toEqual([]);
      expect(await engine.search('heat pump', { includeDomains: ['docs.example.com'] })).toEqual([]);
      expect(await engine.search('heat pump', { excludeDomains: ['wikipedia.org'] })).toEqual([]);
      expect(await engine.search('heat pump -site:wikipedia.org')).toEqual([]);
      expect(asked).toEqual([]);
    });

    it('a search directed at Wikipedia loses the operator and keeps its words', async () => {
      expect(await sent('heat pump site:wikipedia.org')).toBe('heat pump');
      expect(await sent('heat pump site:en.wikipedia.org', { includeDomains: ['en.wikipedia.org'] })).toBe('heat pump');
      expect(await sent('heat pump wikipedia')).toBe('heat pump');
      expect(await sent('wikipedia')).toBe('wikipedia');
    });

    it('a site naming another language edition asks that edition', async () => {
      const results = await engine.search('wärmepumpe', { includeDomains: ['de.wikipedia.org'] });
      expect(asked[0].hostname).toBe('de.wikipedia.org');
      expect(results[0].url).toMatch(/^https:\/\/de\.wikipedia\.org\/wiki\//);
    });

    it('keeps phrases, repairs a lone quote and drops operators the index does not know', async () => {
      expect(await sent('“heat pump” efficiency')).toBe('"heat pump" efficiency');
      expect(await sent('heat pump 5" pipe')).toBe('heat pump 5 pipe');
      expect(await sent('heat pump filetype:pdf after:2024-01-01 -inurl:shop')).toBe('heat pump');
      expect(await engine.search('filetype:pdf')).toEqual([]);
    });

    it('stays under the length limit of the API', async () => {
      const q = await sent('"' + 'heat pump '.repeat(60) + '"');
      expect(q!.length).toBeLessThanOrEqual(300);
      expect(q!.startsWith('heat pump')).toBe(true);
    });
  });

  it('is spaced on its own schedule: a second request right after the first is not sent', async () => {
    resetBreakers();
    _resetGeneralEnginesForTest();
    const entry = getGeneralEngines().find((e) => e.engine.name === 'wikipedia')!;
    await entry.engine.search('one', { deadlineAt: Date.now() + 2_500 });
    const second = await entry.engine.search('two', { deadlineAt: Date.now() + 2_500 }).catch((e: unknown) => e);
    expect(second).toBeInstanceOf(ThrottledError);
    expect((second as ThrottledError).cooldownRemainingMs).toBeGreaterThan(5_000);
    expect(asked).toHaveLength(1);
    resetBreakers();
  });

  it('takes no slot for a search that leaves Wikipedia out', async () => {
    resetBreakers();
    _resetGeneralEnginesForTest();
    const entry = getGeneralEngines().find((e) => e.engine.name === 'wikipedia')!;
    expect(await entry.engine.search('one site:docs.example.com', { deadlineAt: Date.now() + 2_500 })).toEqual([]);
    expect(await entry.engine.search('two', { includeDomains: ['docs.example.com'], deadlineAt: Date.now() + 2_500 })).toEqual([]);
    await entry.engine.search('three', { deadlineAt: Date.now() + 2_500 });
    expect(asked).toHaveLength(1);
    resetBreakers();
  });
});
