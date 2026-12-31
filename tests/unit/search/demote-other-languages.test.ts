import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resetConfig } from '../../../src/config.js';
import { initDatabase, closeDatabase } from '../../../src/cache/db.js';
import { demoteOtherLanguages } from '../../../src/search/language-filter.js';
import { mergeResults } from '../../../src/search/hybrid/merge.js';
import { runSearxngSearch } from '../../../src/search/legacy/searxng-orchestrator.js';
import { SearxngClient } from '../../../src/search/searxng.js';
import type { SmartRouter } from '../../../src/fetch/router.js';
import type { RawSearchResult, SearchEngine, SearchOutput } from '../../../src/types.js';

vi.mock('../../../src/search/validator.js', () => ({
  validateLinks: async <T>(results: T[]) => results,
}));

const page = (id: string, title: string, snippet: string, relevance_score = 0.5): RawSearchResult =>
  ({ url: `https://${id}.example/page`, title, snippet, relevance_score, engine: 'searxng' });

const cs = page('cs', 'Jak vybrat správné boty na běhání', 'Průvodce pro začátečníky a pokročilé běžce, velký test a srovnání', 1);
const sk = page('sk', 'Ako si vybrať bežecké topánky', 'Rady pre začiatočníkov, veľkosť, tvar a najlepšie modely', 0.95);
const fi = page('fi', 'Parhaat juoksukengät 2026', 'Suuri vertailu, testissä kymmenen eniten myytyä mallia ja käyttäjien kokemuksia lenkkipolulta', 0.9);
const et = page('et', 'Kuidas valida õigeid jooksujalatseid', 'Nõuanded algajatele ja edasijõudnutele, võrdlus ja näpunäited', 0.9);
const de = page('de', 'Laufschuhe für Anfänger', 'Welche Modelle für längere Läufe geeignet sind und worauf Käufer beim Kauf achten müssen', 0.9);
const fr = page('fr', 'Chaussures de running préférées', 'Le comparatif complet des modèles testés cette année, légèreté et stabilité étudiées', 0.9);
const en1 = page('en1', 'Best running shoes', 'How to choose running shoes for beginners', 0.6);
const en2 = page('en2', 'Running shoe guide', 'Cushioning, drop and fit compared', 0.4);

const ids = (rows: { url: string }[]): string[] => rows.map((r) => new URL(r.url).hostname.split('.')[0]);

describe('demoteOtherLanguages', () => {
  it('moves Czech and Slovak pages below the rest of an English search and drops none', () => {
    const out = demoteOtherLanguages('how to choose running shoes', [cs, en1, sk, en2]);
    expect(ids(out)).toEqual(['en1', 'en2', 'cs', 'sk']);
    // A later sort by score must not bring them back up.
    expect(ids([...out].sort((a, b) => b.relevance_score - a.relevance_score))).toEqual(['en1', 'en2', 'cs', 'sk']);
  });

  it('keeps a lone or all-Czech set as it is', () => {
    expect(demoteOtherLanguages('how to choose running shoes', [cs])).toEqual([cs]);
    expect(demoteOtherLanguages('how to choose running shoes', [cs, sk])).toEqual([cs, sk]);
  });

  it.each([
    ['Czech with accents', 'nejlepší běžecké boty', cs],
    ['Czech typed without accents', 'jak vybrat boty na behani', cs],
    ['Slovak', 'ako vybrať bežecké topánky', sk],
    ['Finnish', 'miten valita juoksukengät', fi],
    ['Finnish too short to detect', 'juoksukengät testi', fi],
    ['Estonian', 'kuidas valida jooksujalatseid', et],
    ['German', 'laufschuhe für anfänger', de],
    ['German too short to detect', 'schuhe test', de],
    ['French', 'chaussures de running femme', fr],
  ])('leaves a page in the language of the query in place: %s', (_label, query, own) => {
    expect(ids(demoteOtherLanguages(query, [own, en1, en2]))).toEqual([ids([own])[0], 'en1', 'en2']);
  });

  it('counts a query with no detectable language as English against Czech pages only', () => {
    expect(ids(demoteOtherLanguages('kubernetes ingress nginx', [cs, en1]))).toEqual(['en1', 'cs']);
    expect(ids(demoteOtherLanguages('kubernetes ingress nginx', [fi, en1]))).toEqual(['fi', 'en1']);
  });

  it('moves another language down when the query is clearly English', () => {
    expect(ids(demoteOtherLanguages('how to choose running shoes', [fi, en1]))).toEqual(['en1', 'fi']);
  });

  // Why: these pages are in the language of the query, but nothing in the query
  // says so to a detector: no accents, or a word English has too.
  it.each([
    ['praha restaurace', 'Nejlepší restaurace v Praze', 'Průvodce pražskými podniky, česká kuchyně, večeře i oběd', 'Prague restaurants', 'Our favourite places to eat in Prague'],
    ['iphone 17 cena', 'iPhone 17 cena', 'Porovnání nabídek ověřených obchodů, uživatelské recenze', 'iPhone 17 pricing', 'Every storage option compared across carriers'],
    ['vlak brno praha', 'Vlaky Brno - Praha', 'Jízdní řády, ceny jízdenek a doba cesty, přímé spoje', 'Brno to Prague by train', 'Timetables, prices and journey times for Brno'],
    ['letenky londyn', 'Levné letenky do Londýna', 'Srovnání cen, akční nabídky, přímé lety z Prahy, zpáteční jízdenky', 'Flights to London', 'Compare cheap flights to London from any airport'],
    ['recepty', 'Recepty na každý den', 'Vaříme česká jídla: svíčková, guláš, pečené kuře', 'Czech recipes', 'Traditional dishes with photos and step by step'],
    ['best i test 2026', 'Best i test 2026: støvsuger', 'Vi har målt støy og sugeevne på årets støvsugere, både små og større modeller', 'Best vacuums', 'Suction and noise compared for every budget'],
    ['is ilanlari', 'İş ilanları', 'Güncel iş ilanlarını şehir ve sektöre göre inceleyin, başvurunuzu çevrimiçi yapın', 'Job listings', 'Find a job in your city and apply online'],
    ['the tin dung', 'Thẻ tín dụng là gì', 'Hướng dẫn mở thẻ tín dụng trực tuyến, điều kiện và lãi suất', 'Credit cards', 'How to apply for a credit card in Vietnam'],
  ])('leaves the page in place for %s', (query, title, snippet, enTitle, enSnippet) => {
    expect(ids(demoteOtherLanguages(query, [page('own', title, snippet), page('en', enTitle, enSnippet)]))).toEqual(['own', 'en']);
  });

  // Why: the brand is on nearly every page of the set, so it says nothing about
  // the language of the query.
  it.each([
    ['dyson v15 review', 'Dyson V15 recenze', 'Vyzkoušeli jsme nejnovější vysavač, výdrž baterie, příslušenství a sací výkon', 'Dyson V15 Detect review', 'Our verdict after six months of daily use'],
    ['iphone 17 price', 'iPhone 17 cena', 'Porovnání nabídek ověřených obchodů, uživatelské recenze', 'iPhone 17 pricing', 'Every storage option compared across carriers'],
    ['prague restaurants', 'Nejlepší restaurace v Praze', 'Průvodce pražskými podniky, česká kuchyně, večeře i oběd', 'Prague restaurants', 'Our favourite places to eat in Prague'],
    ['oura ring battery life', 'Oura Ring recenze', 'Chytrý prsten měří spánek, výdrž baterie a tělesnou teplotu', 'Oura Ring 4 battery', 'How long the ring lasts between charges'],
  ])('a name shared with the Czech page does not hold it up: %s', (query, title, snippet, enTitle, enSnippet) => {
    expect(ids(demoteOtherLanguages(query, [page('cs', title, snippet), page('en', enTitle, enSnippet)]))).toEqual(['en', 'cs']);
  });

  it('stays fast on a very long query and pages', () => {
    const many = (word: string) => Array.from({ length: 20_000 }, (_, i) => `${word}${String.fromCharCode(97 + (i % 26), 97 + ((i / 26) % 26), 97 + ((i / 676) % 26))}`).join(' ');
    const start = performance.now();
    demoteOtherLanguages(many('query'), [page('cs', 'Účinnost čerpadla při zimě', many('řeč')), ...Array.from({ length: 5 }, (_, i) => page(`en${i}`, 'x', many('page')))]);
    demoteOtherLanguages('a'.repeat(500_000), [page('cs', cs.title, 'ě'.repeat(500_000)), en1]);
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it('does nothing when the caller set a language', () => {
    expect(ids(demoteOtherLanguages('how to choose running shoes', [cs, en1], 'en'))).toEqual(['cs', 'en1']);
  });

  it('one query of several in that language is enough to keep its pages', () => {
    expect(ids(demoteOtherLanguages(['how to choose running shoes', 'nejlepší běžecké boty'], [cs, en1]))).toEqual(['cs', 'en1']);
  });

  it.each([
    ['an English page that names a Czech', 'Antonín Dvořák', 'Czech composer of the New World Symphony, born 1841 in Nelahozeves near Prague'],
    ['an English title the detector takes for Polish', 'Magnesium glycinate sleep benefits', 'Dosage side effects review 2026'],
    ['an English title with a product name', 'Best espresso machines 2026', 'Sage, DeLonghi, Jura, Philips makers tested'],
  ])('leaves %s in place', (_label, title, snippet) => {
    expect(ids(demoteOtherLanguages('best rated of the year', [page('x', title, snippet), en1]))).toEqual(['x', 'en1']);
  });
});

describe('sidecar paths', () => {
  let dir: string;
  const savedDataDir = process.env.WIGOLO_DATA_DIR;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wigolo-demote-'));
    process.env.WIGOLO_DATA_DIR = dir;
    resetConfig();
    initDatabase(join(dir, 'wigolo.db'));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
    if (savedDataDir === undefined) delete process.env.WIGOLO_DATA_DIR;
    else process.env.WIGOLO_DATA_DIR = savedDataDir;
    resetConfig();
  });

  const query = 'how to choose running shoes';

  it('the client orders before it cuts to maxResults', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      results: [cs, sk, en1, en2].map((r) => ({ title: r.title, url: r.url, content: r.snippet, score: r.relevance_score, engine: 'x', engines: ['x'] })),
    }))));
    const client = new SearxngClient('http://aggregator.test');
    expect(ids(await client.search(query, { maxResults: 2 }))).toEqual(['en1', 'en2']);
    expect(ids(await client.search(query, { maxResults: 2, language: 'cs' }))).toEqual(['cs', 'sk']);
  });

  it.each([
    ['a plain search', { query }],
    ['several queries', { query: [query, 'running shoes for beginners'] }],
    ['the single-query path', { query, mode: 'cache' as const }],
  ])('the orchestrator orders before it cuts to max_results: %s', async (_label, input) => {
    const engine: SearchEngine = { name: 'searxng', search: async () => [cs, sk, en1, en2] };
    const out = await runSearxngSearch({ ...input, max_results: 2 }, { engines: [engine], router: {} as SmartRouter });
    expect(out.ok && ids(out.data.results)).toEqual(['en1', 'en2']);
  });

  it('the hybrid merge keeps a moved page below the core results too', () => {
    const output = (results: RawSearchResult[]): SearchOutput => ({ results, query, engines_used: [], total_time_ms: 0 });
    const merged = mergeResults(output([en1, en2]), output([cs]), { queries: query, maxResults: 2 });
    expect(ids(merged.results)).toEqual(['en1', 'en2']);
    // Core found this one itself, so it is not an unasked aggregator page.
    expect(ids(mergeResults(output([cs, en1]), output([cs]), { queries: query }).results)).toEqual(['cs', 'en1']);
  });
});
