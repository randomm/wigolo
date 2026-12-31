import { orderByObjective } from '../objective.js';
import { finishSearch } from '../bing-script.js';
import type {
  SearchProvider,
  SearchContext,
} from '../../providers/search-provider.js';
import type {
  SearchInput,
  SearchOutput,
  StageResult,
} from '../../types.js';
import { createLogger } from '../../logger.js';
import { evaluateSignals } from './signals.js';
import { buildStructuredFallback } from '../answer-synthesis.js';
import { renderCitationsXml } from '../citations.js';
import { canonicalResultUrl } from '../dedup.js';
import { mergeResults } from './merge.js';
import { classifyError } from '../core/engine-warnings.js';
import { capMergedPageReads, noteIncludeContentDeprecated } from '../page-read.js';
import { readObjectiveTargets, readsFollowObjective, restorePageReads } from '../objective-reads.js';
import { searchReadOptions } from '../core/core-provider.js';
import { applyEvidenceDefault } from '../evidence.js';
import { withSearchStatus, engineCountsFromTelemetry } from '../status.js';
import { LEGACY_NO_RESULTS_REASON } from '../legacy/searxng-orchestrator.js';

const log = createLogger('hybrid');

/**
 * Actionable message surfaced per-request when a fallback signal fires in
 * hybrid mode but the search-engine sidecar is not available. Names BOTH fixes
 * because stderr boot lines are invisible to MCP callers (D1). Capability
 * language only.
 */
const SIDECAR_UNAVAILABLE_WARNING =
  'A stronger fallback search was wanted but the search engine sidecar is not available. ' +
  'To enable it, set WIGOLO_SEARXNG_URL to an external instance, or run `wigolo warmup --searxng` to install it.';

export class HybridSearchProvider implements SearchProvider {
  readonly name = 'hybrid' as const;

  constructor(
    private readonly core: SearchProvider,
    private readonly searxng: SearchProvider,
    /**
     * Whether the sidecar can actually serve the fallback (external URL or an
     * installed, ready process). Defaults true so the merge path is exercised
     * unchanged; when false and a signal fires, the fallback is SKIPPED and a
     * per-request warning is attached instead (D1 degrade).
     */
    private readonly searxngAvailable: boolean = true,
  ) {}

  async search(
    input: SearchInput,
    ctx: SearchContext,
  ): Promise<StageResult<SearchOutput>> {
    return orderByObjective(await this.searchAndFilter(input, ctx), input.objective);
  }

  private async searchAndFilter(input: SearchInput, ctx: SearchContext): Promise<StageResult<SearchOutput>> {
    const sourceUrls: string[] = [];
    const answerMode = input.format === 'answer' || input.format === 'stream_answer';
    const scriptFilterStats = { dropped: 0, ...(answerMode && { sourceUrls }) };
    const result = await this.searchBatch(input, { ...ctx, scriptFilterStats });
    const key = (url: string) => canonicalResultUrl(url).key;
    const finished = finishSearch(input.query, result, scriptFilterStats.dropped, key);
    if (!result.ok || !finished.ok || !result.data.answer) return finished;

    const data = finished.data;
    if (data.results.length === result.data.results.length) return finished;

    const visible = new Set(data.results);
    const removed = new Set(result.data.results.filter(row => !visible.has(row)).map(row => key(row.url)));
    if (!sourceUrls.some(url => removed.has(key(url)))) return finished;

    const fallback = buildStructuredFallback(data.results, data.query);
    if (fallback.answer) {
      data.answer = fallback.answer;
      data.citations = fallback.citations;
      if (input.citation_format === 'anthropic_tags') data.citations_xml = renderCitationsXml(fallback.citations);
    } else {
      delete data.answer;
      delete data.citations;
      delete data.citations_xml;
    }
    return finished;
  }

  private async searchBatch(input: SearchInput, ctx: SearchContext): Promise<StageResult<SearchOutput>> {
    const start = Date.now();
    const callContext = {
      ...ctx,
      ...(this.searxngAvailable && { skipLastResort: true }),
      offQueryRenewed: new Set<string>(),
      deferResultFilter: true,
      scriptSources: new Map<string, object>(),
      ...(readsFollowObjective(input) && { pageReads: new Map(), objectiveReads: new Map() }),
    };
    const coreResult = await this.core.search(input, callContext);
    if (!coreResult.ok) {
      log.warn('core search failed; not running fallback', {
        error: coreResult.error,
        reason: coreResult.error_reason,
      });
      return coreResult;
    }

    const fired = evaluateSignals(input, coreResult.data);

    if (fired.length === 0) {
      log.debug('no fallback signal fired; returning core result');
      return {
        ok: true,
        data: { ...coreResult.data, fallback_signal: null },
      };
    }

    const signalLabel = fired.join('+');

    // D1 degrade: a signal fired but the sidecar can't serve the fallback. Skip
    // it and surface a per-request, actionable warning rather than searching
    // with empty engines (which returns junk).
    if (!this.searxngAvailable) {
      log.warn('fallback signal fired but search engine sidecar unavailable; skipping fallback', {
        signals: fired,
      });
      const data: SearchOutput = { ...coreResult.data, fallback_signal: signalLabel };
      if (!data.warning) data.warning = SIDECAR_UNAVAILABLE_WARNING;
      return { ok: true, data };
    }

    log.info('fallback signal fired; running searxng', { signals: fired });

    // The fallback counts as one more engine in the status.
    const withFallback = (data: SearchOutput, fallbackFailed: boolean): StageResult<SearchOutput> => {
      const core = engineCountsFromTelemetry(data);
      // fork: core telemetry never names the fallback's own engine, so a search
      // with no results could not say that the fallback was blocked too.
      const asked = new Set((data.engine_telemetry ?? []).map((t) => t.name));
      const extra = new Map(engineFailures.filter((f) => !asked.has(f.engine)).map((f) => [f.engine, f.message]));
      if (fallbackFailed && extra.size > 0) {
        data.engine_warnings = [
          ...(data.engine_warnings ?? []),
          ...[...extra].map(([engine, message]) => ({ engine, code: classifyError(message).code, message })),
        ];
      }
      return withSearchStatus(
        { ok: true, data },
        { total: core.total + 1, failed: core.failed + (fallbackFailed ? 1 : 0) },
      );
    };

    // fork: core has just asked the direct engines. Asking them again here
    // doubled their load and got nothing new, so the fallback is the sidecar
    // alone, unless the caller named engines or the sidecar is not in the pool.
    const engineFailures: Array<{ engine: string; message: string }> = [];
    const sidecar = (ctx.engines ?? []).filter((e) => e.name === 'searxng');
    const fallbackContext = {
      ...callContext,
      engineFailures,
      ...(sidecar.length > 0 && !input.search_engines?.length && { engines: sidecar }),
    };

    let searxngResult: StageResult<SearchOutput>;
    try {
      searxngResult = await this.searxng.search(input, fallbackContext);
    } catch (err) {
      log.warn('searxng fallback threw; returning core result', {
        error: String(err),
        signals: fired,
      });
      return withFallback({ ...coreResult.data, fallback_signal: signalLabel }, true);
    }

    if (!searxngResult.ok) {
      log.warn('searxng fallback failed; returning core result', {
        error: searxngResult.error,
        reason: searxngResult.error_reason,
        signals: fired,
      });
      // A zero-result error with no engine errors means the fallback answered with nothing.
      const answeredEmpty =
        searxngResult.error === 'no_results' && searxngResult.error_reason === LEGACY_NO_RESULTS_REASON;
      return withFallback({ ...coreResult.data, fallback_signal: signalLabel }, !answeredEmpty);
    }

    const merged = mergeResults(coreResult.data, searxngResult.data, {
      maxResults: input.max_results,
      scriptSources: callContext.scriptSources,
      queries: input.query,
      language: input.language,
      asked: input,
    });

    const totalTime = Math.max(
      coreResult.data.total_time_ms,
      searxngResult.data.total_time_ms,
    );

    const paths = [coreResult.data.ranking_path, searxngResult.data.ranking_path];
    const data: SearchOutput = {
      ...coreResult.data,
      ranking_path: paths.includes('ml') ? 'ml' : 'standard',
      results: capMergedPageReads(input, merged.results),
      engines_used: merged.engines_used,
      total_time_ms: totalTime,
      fallback_signal: signalLabel,
    };

    // fork: core found nothing, or only articles that now rank below the
    // fallback's pages. Its warning and notice describe a search that failed or
    // the answer that is replaced here; the fallback's own warning is added below.
    const fallback = searxngResult.data;
    const replaced = fallback.results.length > 0 && (coreResult.data.results.length === 0 || fired.includes('partial_index_only'));
    if (replaced) {
      delete data.warning;
      delete data.notice;
      noteIncludeContentDeprecated(input, data);
      for (const field of [
        'answer', 'citations', 'citations_xml', 'evidence',
        'synthesis_status', 'synthesis_provider', 'synthesis_model', 'synthesis_advice',
      ] as const) delete data[field];
      const { answer, citations, citations_xml, evidence } = fallback;
      Object.assign(data, { ...(answer && { answer }), ...(evidence && { evidence }), ...(citations_xml && { citations_xml }) });
      if (citations?.length) data.citations = citations;
      else if (coreResult.data.citations?.length) {
        data.citations = data.results.map(({ url, title, snippet }, i) => ({ index: i + 1, url, title, snippet }));
      }
      if (input.citation_format === 'anthropic_tags' && data.citations && !data.citations_xml) {
        data.citations_xml = renderCitationsXml(data.citations);
      }
    }

    // fork: the merge cuts and reorders, so a page the fallback cites may not be
    // among the results. What cites one is written again from the merged rows.
    // Elsewhere core's own answer stands, as upstream has it.
    const rowKey = (url: string): string => canonicalResultUrl(url).key;
    const shown = new Set(data.results.map((r) => rowKey(r.url)));
    if (replaced && [...(data.citations ?? []), ...(data.evidence ?? [])].some((c) => !shown.has(rowKey(c.url)))) {
      const { citations: oldCitations, evidence: oldEvidence } = data;
      delete data.citations;
      delete data.citations_xml;
      delete data.evidence;
      if (data.answer) {
        const rebuilt = buildStructuredFallback(data.results, data.query);
        for (const field of ['answer', 'synthesis_status', 'synthesis_provider', 'synthesis_model', 'synthesis_advice'] as const) delete data[field];
        if (rebuilt.answer) Object.assign(data, { answer: rebuilt.answer, citations: rebuilt.citations });
      } else if (oldEvidence) {
        await applyEvidenceDefault(input, data, data.results, data.query);
      }
      const { citations } = data as SearchOutput;
      if (oldCitations && !data.answer && !citations?.length) {
        data.citations = data.results.map(({ url, title, snippet }, i) => ({ index: i + 1, url, title, snippet }));
      }
      if (input.citation_format === 'anthropic_tags' && data.citations && !data.citations_xml) {
        data.citations_xml = renderCitationsXml(data.citations);
      }
    }
    // So that an answer citing a page the last filter drops is written again.
    if (replaced && data.answer) callContext.scriptFilterStats?.sourceUrls?.push(...(data.citations ?? []).map((c) => c.url));

    // Each backend read its own objective top N; the merge can rank a page
    // neither read into the top N, so the merged reply reads its own.
    if (callContext.pageReads && callContext.objectiveReads) {
      const restored = restorePageReads(callContext.pageReads, merged.results);
      const answerMode = input.format === 'answer' || input.format === 'stream_answer';
      // An answer was already written and its page text is not returned: read nothing.
      const router = answerMode && !input.include_full_markdown ? undefined : ctx.router;
      const guided = await readObjectiveTargets(input, restored, router, searchReadOptions(input, start), callContext.objectiveReads);
      data.results = guided.items;
      if (answerMode) {
        if (!input.include_full_markdown) {
          for (const r of data.results) r.markdown_content = undefined;
        }
      } else {
        delete data.evidence;
        delete data.citations;
        delete data.citations_xml;
        await applyEvidenceDefault(input, data, data.results, data.query);
      }
    }

    if (merged.engine_outcomes) {
      data.engine_outcomes = merged.engine_outcomes;
    } else {
      delete data.engine_outcomes;
    }

    if (searxngResult.data.warning && !data.warning) {
      data.warning = searxngResult.data.warning;
    }

    // On the merge path the fallback counts as failed when any of its own
    // engines failed; a fallback that answered cleanly, even with nothing, did not.
    const fbReason = searxngResult.data.reason;
    return withFallback(data, fbReason === 'all_engines_failed' || fbReason === 'some_engines_failed');
  }
}
