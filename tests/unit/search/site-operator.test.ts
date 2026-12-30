import { describe, it, expect } from 'vitest';
import { liftSiteOperators, parseSiteOperators } from '../../../src/search/site-operator.js';

describe('parseSiteOperators', () => {
  it.each([
    ['site:go.dev bootstrap toolchain', { query: 'bootstrap toolchain', include: ['go.dev'], exclude: [], paths: [] }],
    ['release notes site:https://www.Example.com/', { query: 'release notes', include: ['example.com'], exclude: [], paths: [] }],
    ['budget site:.gov', { query: 'budget', include: ['gov'], exclude: [], paths: [] }],
    ['budget site:*.example.org', { query: 'budget', include: ['example.org'], exclude: [], paths: [] }],
    ['rust async -site:reddit.com', { query: 'rust async', include: [], exclude: ['reddit.com'], paths: [] }],
    ['(site:a.com OR site:b.org) pricing', { query: 'pricing', include: ['a.com', 'b.org'], exclude: [], paths: [] }],
    ['pricing site:a.com | site:b.org', { query: 'pricing', include: ['a.com', 'b.org'], exclude: [], paths: [] }],
    ['best laptop NOT site:reddit.com', { query: 'best laptop', include: [], exclude: ['reddit.com'], paths: [] }],
    ['login site:example.com -site:www.example.com', { query: 'login', include: ['example.com'], exclude: ['www.example.com'], paths: [] }],
    ['tax site:www.gov.uk', { query: 'tax', include: ['www.gov.uk'], exclude: [], paths: [] }],
    ['"exact phrase" site:a.com', { query: '"exact phrase"', include: ['a.com'], exclude: [], paths: [] }],
  ])('%s', (query, expected) => {
    expect(parseSiteOperators(query)).toEqual(expected);
  });

  it('keeps the words of a path in the query, since a domain filter cannot carry them', () => {
    expect(parseSiteOperators('site:github.com/openai/codex sandbox openai')).toEqual({
      query: 'sandbox openai codex',
      include: ['github.com'],
      exclude: [],
      paths: ['github.com/openai/codex'],
    });
  });

  it('searches for the site itself when the query is only the operator', () => {
    expect(parseSiteOperators('site:go.dev')).toMatchObject({ query: 'go.dev', include: ['go.dev'] });
    expect(parseSiteOperators('site:go.dev/doc/install')).toMatchObject({ query: 'doc install', include: ['go.dev'] });
  });

  it.each([
    'plain query',
    'how does the "site:example.com foo" operator work',
    'what is a website:builder',
    'site: operator syntax',
    'site:not_a_host/ words',
    'tutorials OR site:a.com',
    'best laptop -(site:reddit.com OR site:quora.com)',
    'best laptop NOT (site:reddit.com OR site:quora.com)',
  ])('leaves %s alone', (query) => {
    expect(parseSiteOperators(query)).toBeNull();
  });
});

describe('liftSiteOperators', () => {
  it('stays quick on a hostile query', () => {
    const started = performance.now();
    for (const pad of [' ', '/', '.']) liftSiteOperators({ query: `site:a.com${pad.repeat(200_000)}x` });
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('leaves path words out of an exact phrase', () => {
    expect(liftSiteOperators({ query: 'hydration failed site:github.com/vercel/next.js', exact_match: true }).input.query).toBe('hydration failed');
  });

  it('reports a path only when every named site has one', () => {
    expect(liftSiteOperators({ query: 'site:react.dev/reference hooks' }).paths).toEqual(['react.dev/reference']);
    expect(liftSiteOperators({ query: 'site:react.dev/reference OR site:nextjs.org hooks' }).paths).toEqual([]);
  });

  it('turns the operators into domain filters without changing the caller input', () => {
    const input = { query: 'site:go.dev modules -site:old.go.dev', max_results: 5 };
    expect(liftSiteOperators(input).input).toEqual({
      query: 'modules', max_results: 5, include_domains: ['go.dev'], exclude_domains: ['old.go.dev'],
    });
    expect(input).toEqual({ query: 'site:go.dev modules -site:old.go.dev', max_results: 5 });
  });

  it('adds an exclusion to the caller exclusions', () => {
    expect(liftSiteOperators({ query: 'x -site:a.com', exclude_domains: ['b.com'] }).input.exclude_domains).toEqual(['b.com', 'a.com']);
  });

  it('narrows a caller include_domains and never widens it', () => {
    expect(liftSiteOperators({ query: 'x site:docs.a.com', include_domains: ['a.com'] }).input.include_domains).toEqual(['docs.a.com']);
    const other = { query: 'x site:b.com', include_domains: ['a.com'] };
    expect(liftSiteOperators(other).input).toBe(other);
  });

  it('lifts from an array only when every query names a site', () => {
    expect(liftSiteOperators({ query: ['x site:a.com', 'y site:b.com'] }).input).toMatchObject({
      query: ['x', 'y'], include_domains: ['a.com', 'b.com'],
    });
    const mixed = { query: ['x site:a.com', 'y'] };
    expect(liftSiteOperators(mixed).input).toBe(mixed);
    const unlike = { query: ['x -site:a.com', 'y -site:b.com'] };
    expect(liftSiteOperators(unlike).input).toBe(unlike);
  });
});
