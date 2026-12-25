import { describe, expect, it } from 'vitest';
import type { CrawlInput } from '../../../src/types.js';
import type { DiffInput } from '../../../src/tools/diff.js';
import { DEFAULT_CACHE_QUERY_LIMIT } from '../../../src/tools/cache.js';
import {
  CACHE_TOOL_SCHEMA,
  CRAWL_TOOL_SCHEMA,
  DIFF_TOOL_SCHEMA,
  EXTRACT_TOOL_SCHEMA,
} from '../../../src/server/tool-schemas.js';

type CrawlStrategy = NonNullable<CrawlInput['strategy']>;
type OldDiffSide = NonNullable<DiffInput['old']>;
type NewDiffSide = NonNullable<DiffInput['new']>;

// `satisfies` makes adding a strategy or diff-side key to the handler input a
// compile-time error here until this contract is updated too.
const crawlStrategyCoverage = {
  bfs: true,
  dfs: true,
  sitemap: true,
  map: true,
  auto: true,
} satisfies Record<CrawlStrategy, true>;

const oldDiffSideCoverage = {
  url: true,
  markdown: true,
  content_hash: true,
} satisfies Record<keyof OldDiffSide, true>;

const newDiffSideCoverage = {
  url: true,
  markdown: true,
  content_hash: true,
} satisfies Record<keyof NewDiffSide, true>;

describe('advertised tool schema contracts', () => {
  it('advertises exactly the CrawlInput strategy union', () => {
    const strategy = CRAWL_TOOL_SCHEMA.properties.strategy as { enum: CrawlStrategy[]; description: string };
    expect([...strategy.enum].sort()).toEqual(Object.keys(crawlStrategyCoverage).sort());
    expect(strategy.description).toContain('auto');
  });

  it('advertises only the extract execution mode the handler acts on', () => {
    const executionMode = EXTRACT_TOOL_SCHEMA.properties.execution_mode as {
      enum?: string[];
      description?: string;
    };
    expect(executionMode.enum).toEqual(['stealth']);
    expect(executionMode.description).toBeTruthy();
  });

  it('derives the cache limit description from the handler default', () => {
    const limit = CACHE_TOOL_SCHEMA.properties.limit as { description: string };
    expect(DEFAULT_CACHE_QUERY_LIMIT).toBeTypeOf('number');
    expect(limit.description).toContain(`default ${DEFAULT_CACHE_QUERY_LIMIT}`);
  });

  it.each([
    ['old', oldDiffSideCoverage],
    ['new', newDiffSideCoverage],
  ] as const)('advertises the %s side properties accepted by resolveSide', (side, coverage) => {
    const schema = DIFF_TOOL_SCHEMA.properties[side] as {
      properties: Record<string, unknown>;
      additionalProperties: boolean;
    };
    expect(Object.keys(schema.properties).sort()).toEqual(Object.keys(coverage).sort());
    expect(schema.additionalProperties).toBe(true);
  });
});
