import type {
  DiffOutput,
  DiffOutputShape,
  DiffGranularity,
  StageResult,
  StageError,
} from '../types.js';
import type { SmartRouter } from '../fetch/router.js';
import { computeDiffEnvelope } from '../cache/diff-engine.js';
import { getCachedContent, getCachedContentByHash, isExpired, normalizeUrl } from '../cache/store.js';
import { handleFetch } from './fetch.js';
import { createLogger } from '../logger.js';

const log = createLogger('cache');

const VALID_OUTPUT: DiffOutputShape[] = ['unified', 'hunks', 'summary'];
const VALID_GRANULARITY: DiffGranularity[] = ['line', 'word', 'section'];
const CONTENT_HASH_RE = /^[0-9a-f]{64}$/i;

export interface DiffSide {
  url?: string;
  markdown?: string;
  content_hash?: string;
}

export interface DiffInput {
  old?: DiffSide;
  new?: DiffSide;
  output?: DiffOutputShape;
  granularity?: DiffGranularity;
}

type SideResult =
  | { ok: true; markdown: string }
  | ({ ok: false } & Omit<StageError, 'stage'>);

// fork: MCP, REST, and REPL share cached-old versus live-new diff behavior.
async function fetchLiveSide(url: string, router: SmartRouter): Promise<SideResult> {
  // No output budget: a capped body would read as a deleted tail in the diff.
  const fetched = await handleFetch({ url, force_refresh: true, max_tokens_out: Number.MAX_SAFE_INTEGER }, router);
  if (!fetched.ok) return fetched;
  return { ok: true, markdown: fetched.data.markdown };
}

// Spelling variants of one address share a cache row, so they count as the same page.
function isSamePage(a: string | undefined, b: string | undefined): boolean {
  if (a === b) return true;
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  try {
    return normalizeUrl(a) === normalizeUrl(b);
  } catch {
    return false;
  }
}

async function resolveSide(
  side: DiffSide | undefined,
  label: 'old' | 'new',
  router?: SmartRouter,
  forceLive = false,
): Promise<SideResult> {
  if (!side || (side.markdown === undefined && side.content_hash === undefined && side.url === undefined)) {
    return {
      ok: false,
      error: 'invalid_input',
      error_reason: `${label}.markdown, ${label}.content_hash, or ${label}.url is required`,
    };
  }
  if (typeof side.markdown === 'string') {
    return { ok: true, markdown: side.markdown };
  }
  if (side.content_hash !== undefined) {
    if (typeof side.content_hash !== 'string' || !CONTENT_HASH_RE.test(side.content_hash)) {
      return {
        ok: false,
        error: 'invalid_input',
        error_reason: `${label}.content_hash must be a 64-character hexadecimal string`,
      };
    }
    const cached = getCachedContentByHash(side.content_hash.toLowerCase());
    if (!cached || isExpired(cached)) {
      return {
        ok: false,
        error: 'cache_miss',
        error_reason: `No cached content for ${label}.content_hash ${side.content_hash}. The cache keeps only the latest copy of a page, so a hash of an older version cannot be found.`,
      };
    }
    return { ok: true, markdown: cached.markdown };
  }
  if (typeof side.url === 'string') {
    // Pre-validate so `normalizeUrl` (called by `getCachedContent`) doesn't
    // throw `TypeError: Invalid URL` on garbage input. Returning a structured
    // envelope here keeps the surface consistent with the other input-shape
    // errors above.
    if (!URL.canParse(side.url)) {
      return {
        ok: false,
        error: 'invalid_input',
        error_reason: `${label}.url is not a valid absolute URL: ${JSON.stringify(side.url)}`,
      };
    }
    // The old side always has router omitted, so old.url can only read cache.
    // A same-URL new side must skip its own cache read: the old read above has
    // already captured the body that the live fetch is about to overwrite.
    if (forceLive && router) return fetchLiveSide(side.url, router);

    const cached = getCachedContent(side.url);
    if (cached && !isExpired(cached)) {
      return { ok: true, markdown: cached.markdown };
    }
    if (router) return fetchLiveSide(side.url, router);
    return {
      ok: false,
      error: 'cache_miss',
      error_reason: `No cached content for ${side.url}. Run \`fetch\` or \`crawl\` first to populate the cache, or pass the markdown directly.`,
    };
  }
  return {
    ok: false,
    error: 'invalid_input',
    error_reason: `${label}.markdown, ${label}.content_hash, or ${label}.url is required`,
  };
}

export async function handleDiff(
  input: DiffInput | Record<string, unknown>,
  router?: SmartRouter,
): Promise<StageResult<DiffOutput>> {
  const inp = input as DiffInput;

  const output: DiffOutputShape = inp.output ?? 'unified';
  const granularity: DiffGranularity = inp.granularity ?? 'line';

  if (!VALID_OUTPUT.includes(output)) {
    return {
      ok: false,
      error: 'invalid_input',
      error_reason: `Invalid output mode '${output}'. Expected one of: ${VALID_OUTPUT.join(', ')}.`,
      stage: 'diff',
    };
  }
  if (!VALID_GRANULARITY.includes(granularity)) {
    return {
      ok: false,
      error: 'invalid_input',
      error_reason: `Invalid granularity '${granularity}'. Expected one of: ${VALID_GRANULARITY.join(', ')}.`,
      stage: 'diff',
    };
  }

  // Resolve old first: a live fetch of the same URL overwrites its cache row.
  const oldSide = await resolveSide(inp.old, 'old');
  if (!oldSide.ok) {
    return { ...oldSide, stage: 'diff' };
  }

  const oldUrl = inp.old?.url;
  const sameUrl = inp.new !== undefined && isSamePage(inp.new.url, oldUrl);
  const forceLive = Boolean(
    router && typeof oldUrl === 'string' && (inp.new === undefined || sameUrl),
  );
  const newInput = inp.new === undefined && forceLive ? { url: oldUrl } : inp.new;
  const newSide = await resolveSide(newInput, 'new', router, forceLive);
  if (!newSide.ok) {
    return { ...newSide, stage: 'diff' };
  }

  try {
    const data = computeDiffEnvelope({
      oldMarkdown: oldSide.markdown,
      newMarkdown: newSide.markdown,
      output,
      granularity,
    });
    return { ok: true, data };
  } catch (err) {
    log.error('diff computation failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return {
      ok: false,
      error: 'diff_failed',
      error_reason: err instanceof Error ? err.message : String(err),
      stage: 'diff',
    };
  }
}
