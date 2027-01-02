import { orderByObjective } from '../objective.js';
import { finishSearch } from '../bing-script.js';
import type {
  SearchProvider,
  SearchContext,
} from '../../providers/search-provider.js';
import type {
  SearchInput,
  SearchOutput,
  SearchEngine,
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
import { isPartialIndexRow, markPartialIndexRow } from '../partial-index.js';
import { matchesQuery, onePaidRequest, paidStepReason } from './paid-step.js';
import { normaliseEngineList } from '../../util/engine-list.js';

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

interface PaidDependency {
  engine: SearchEngine;
  ready: () => boolean;
}

interface FallbackMergeOptions {
  weakKeys?: ReadonlySet<string>;
  rebuildCitations?: boolean;
}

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
    // fork: the optional paid engine is deliberately last, after the free
    // sidecar and the free answer have been finalized.
    private readonly paid?: PaidDependency,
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

  private withFallback(
    data: SearchOutput,
    fallbackFailed: boolean,
    engineFailures: Array<{ engine: string; message: string }>,
  ): StageResult<SearchOutput> {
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
  }

  /** The sidecar and Kagi share this finalization path verbatim. */
  private async mergeFallback(
    base: SearchOutput,
    fallbackResult: StageResult<SearchOutput>,
    signalLabel: string,
    callContext: SearchContext,
    input: SearchInput,
    start: number,
    engineFailures: Array<{ engine: string; message: string }>,
    options: FallbackMergeOptions = {},
  ): Promise<StageResult<SearchOutput>> {
    if (!fallbackResult.ok) {
      // A zero-result error with no engine errors means the fallback answered
      // with nothing rather than failing.
      const answeredEmpty =
        fallbackResult.error === 'no_results' && fallbackResult.error_reason === LEGACY_NO_RESULTS_REASON;
      return this.withFallback({ ...base, fallback_signal: signalLabel }, !answeredEmpty, engineFailures);
    }

    const fallback = fallbackResult.data;
    const merged = mergeResults(base, fallback, {
      maxResults: input.max_results,
      scriptSources: callContext.scriptSources,
      queries: input.query,
      language: input.language,
      asked: input,
      weakKeys: options.weakKeys,
    });

    const totalTime = Math.max(
      base.total_time_ms,
      fallback.total_time_ms,
    );

    const paths = [base.ranking_path, fallback.ranking_path];
    const data: SearchOutput = {
      ...base,
      ranking_path: paths.includes('ml') ? 'ml' : 'standard',
      results: capMergedPageReads(input, merged.results),
      engines_used: merged.engines_used,
      total_time_ms: totalTime,
      fallback_signal: signalLabel,
    };

    // fork: core found nothing, or only articles that now rank below the
    // fallback's pages. Its warning and notice describe a search that failed or
    // the answer that is replaced here; the fallback's own warning is added below.
    const replaced = fallback.results.length > 0 && (base.results.length === 0 || signalLabel.split('+').includes('partial_index_only'));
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
      else if (base.citations?.length) {
        data.citations = data.results.map(({ url, title, snippet }, i) => ({ index: i + 1, url, title, snippet }));
      }
      if (input.citation_format === 'anthropic_tags' && data.citations && !data.citations_xml) {
        data.citations_xml = renderCitationsXml(data.citations);
      }
    }

    const answerMode = input.format === 'answer' || input.format === 'stream_answer';
    // fork: the merge cuts and reorders, so a page the fallback cites may not be
    // among the results. What cites one is written again from the merged rows.
    // Elsewhere core's own answer stands, as upstream has it.
    const rowKey = (url: string): string => canonicalResultUrl(url).key;
    const shown = new Set(data.results.map((r) => rowKey(r.url)));
    const missingCitation =
      [...(data.citations ?? []), ...(data.evidence ?? [])].some((c) => !shown.has(rowKey(c.url)));
    const missingAnswerCitation = options.rebuildCitations === true && answerMode && !!data.answer && !data.citations?.length;
    if ((replaced || options.rebuildCitations) && (missingCitation || missingAnswerCitation)) {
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
    if ((replaced || options.rebuildCitations) && data.answer) {
      callContext.scriptFilterStats?.sourceUrls?.push(...(data.citations ?? []).map((c) => c.url));
    }

    // Each backend read its own objective top N; the merge can rank a page
    // neither read into the top N, so the merged reply reads its own.
    if (callContext.pageReads && callContext.objectiveReads) {
      const restored = restorePageReads(callContext.pageReads, merged.results);
      // An answer was already written and its page text is not returned: read nothing.
      const router = answerMode && !input.include_full_markdown ? undefined : callContext.router;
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

    if (fallback.warning && !data.warning) {
      data.warning = fallback.warning;
    }

    // On the merge path the fallback counts as failed when any of its own
    // engines failed; a fallback that answered cleanly, even with nothing, did not.
    const fbReason = fallback.reason;
    return this.withFallback(data, fbReason === 'all_engines_failed' || fbReason === 'some_engines_failed', engineFailures);
  }

  private paidSignal(label: string | null | undefined, reason: string): string {
    // fork: retain the free fallback labels and make the paid reason visible.
    return `${label ? `${label}+` : ''}paid:${reason}`;
  }

  private paidFailure(
    free: StageResult<SearchOutput> & { ok: true },
    reason: string | null,
    message: string,
  ): StageResult<SearchOutput> {
    // fork: a failed paid request never changes the free rows or status. Keep
    // one actionable warning for Kagi and leave any sidecar warning in place.
    const text = message || 'Kagi request failed';
    const data: SearchOutput = {
      ...free.data,
      fallback_signal: reason === null ? free.data.fallback_signal : this.paidSignal(free.data.fallback_signal, reason),
      engine_warnings: [
        ...(free.data.engine_warnings ?? []).filter((warning) => warning.engine !== 'kagi'),
        { engine: 'kagi', code: classifyError(text).code, message: text },
      ],
    };
    return { ok: true, data };
  }

  private paidEmpty(
    free: StageResult<SearchOutput> & { ok: true },
    reason: string,
  ): StageResult<SearchOutput> {
    // fork: an empty paid answer is not an engine failure and adds no warning.
    return { ok: true, data: { ...free.data, fallback_signal: this.paidSignal(free.data.fallback_signal, reason) } };
  }

  private async runPaidStep(
    input: SearchInput,
    free: StageResult<SearchOutput>,
    callContext: SearchContext,
    start: number,
    engineFailures: Array<{ engine: string; message: string }>,
    articles: ReadonlySet<string>,
  ): Promise<StageResult<SearchOutput>> {
    if (!free.ok) return free;
    let ready = false;
    try {
      ready = this.paid?.ready() ?? false;
    } catch {
      ready = false;
    }
    const rowKey = (row: { url: string }): string => canonicalResultUrl(row.url).key;
    // The merge copies rows without this mark. It is put back only here, so a
    // search without the paid step is not touched.
    if (ready) for (const row of free.data.results) if (articles.has(rowKey(row))) markPartialIndexRow(row);
    const reason = paidStepReason(input, free.data);
    const named = normaliseEngineList(input.search_engines);
    const onlyKagi = named?.length === 1 && named[0] === 'kagi';
    if (reason === null) return free;

    if (!this.paid || !ready) {
      // fork: an explicit Kagi-only request gets a useful setup warning rather
      // than an unknown-engine failure; automatic paid steps stay silent.
      if (onlyKagi) {
        return this.paidFailure(free, null, 'Kagi is not set up: set WIGOLO_KAGI_API_KEY and keep both spending limits above zero');
      }
      return free;
    }

    const firstQuery = Array.isArray(input.query) ? input.query[0] ?? '' : input.query;
    // fork: exact_match quotes are intentional; otherwise use the caller's
    // original text rather than a variant or an orchestrator-added quote.
    const trimmed = input.exact_match ? firstQuery.trim().replace(/^"|"$/g, '') : firstQuery;
    const originalQuery = input.exact_match && trimmed ? `"${trimmed}"` : firstQuery;
    const adapter = onePaidRequest(this.paid.engine, originalQuery);
    // fork: the legacy orchestrator quotes exact queries in place. Give it a
    // copy so the adapter still receives the caller's original text.
    const paidInput: SearchInput = {
      ...input,
      query: Array.isArray(input.query) ? [...input.query] : input.query,
    };
    let paidResult: StageResult<SearchOutput>;
    const failureStart = engineFailures.length;
    try {
      paidResult = await this.searxng.search(paidInput, {
        ...callContext,
        engines: [adapter],
        // Its warning is about the sidecar, which is not asked here.
        backendStatus: undefined,
        engineFailures,
        noResultCache: true,
      });
    } catch (err) {
      return this.paidFailure(free, reason, err instanceof Error ? err.message : String(err));
    }

    let kagiFailure: { engine: string; message: string } | undefined;
    for (let i = engineFailures.length - 1; i >= failureStart; i--) {
      if (engineFailures[i].engine === 'kagi') {
        kagiFailure = engineFailures[i];
        break;
      }
    }
    if (!paidResult.ok) {
      const answeredEmpty =
        paidResult.error === 'no_results' && paidResult.error_reason === LEGACY_NO_RESULTS_REASON && !kagiFailure;
      if (answeredEmpty) return this.paidEmpty(free, reason);
      return this.paidFailure(free, reason, kagiFailure?.message ?? paidResult.error_reason);
    }

    const paid = paidResult.data;
    const failed = paid.status === 'failed' || paid.reason === 'all_engines_failed' || paid.reason === 'some_engines_failed';
    if (paid.results.length === 0) {
      if (kagiFailure || failed) {
        return this.paidFailure(free, reason, kagiFailure?.message ?? paid.warning ?? paid.error ?? 'Kagi request failed');
      }
      return this.paidEmpty(free, reason);
    }

    // fork: LegacySearxngProvider normally records contributors itself. Keep
    // the public engines_used contract even for a filtered/fake fallback.
    const paidWithEngine: SearchOutput = paid.engines_used.includes('kagi')
      ? paid
      : { ...paid, engines_used: [...paid.engines_used, 'kagi'] };
    // Kagi was asked because these rows do not answer the query, so they go last.
    const weakKeys = reason === 'domain_filter_short' || reason === 'asked_for'
      ? undefined
      : new Set(free.data.results.filter((row) => !matchesQuery(input, row)).map(rowKey));
    let merged: StageResult<SearchOutput>;
    try {
      merged = await this.mergeFallback(
        free.data,
        { ok: true, data: paidWithEngine },
        typeof free.data.fallback_signal === 'string' ? free.data.fallback_signal : '',
        callContext,
        input,
        start,
        engineFailures,
        { weakKeys, rebuildCitations: true },
      );
    } catch (err) {
      return this.paidFailure(free, reason, err instanceof Error ? err.message : String(err));
    }
    if (!merged.ok) return merged;
    const data: SearchOutput = {
      ...merged.data,
      fallback_signal: this.paidSignal(free.data.fallback_signal, reason),
    };
    // fork: a useful Kagi answer removes the obsolete missing-sidecar advice.
    if (data.warning === SIDECAR_UNAVAILABLE_WARNING) delete data.warning;
    // fork: do not leave a stale all-engines-failed warning after Kagi answered.
    if ((free.data.status === 'failed' || free.data.reason === 'all_engines_failed') &&
        (data.warning === 'all engines failed or no results' || data.warning === 'all engines failed')) {
      delete data.warning;
    }
    return { ok: true, data };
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
    // fork: Kagi is not a free engine. Remove it only from the free providers'
    // allowlist; an explicit Kagi-only search still gets the normal free roster.
    const hasKagiFilter = normaliseEngineList(input.search_engines)?.includes('kagi');
    const freeEngineList = hasKagiFilter
      ? input.search_engines!.filter((engine) => engine.trim().toLowerCase() !== 'kagi')
      : undefined;
    const freeInput: SearchInput = hasKagiFilter
      ? {
          ...input,
          query: Array.isArray(input.query) ? [...input.query] : input.query,
          search_engines: normaliseEngineList(freeEngineList) ? freeEngineList : undefined,
        }
      : input;
    const coreResult = await this.core.search(freeInput, callContext);
    if (!coreResult.ok) {
      log.warn('core search failed; not running fallback', {
        error: coreResult.error,
        reason: coreResult.error_reason,
      });
      return coreResult;
    }

    const fired = evaluateSignals(input, coreResult.data);
    const signalLabel = fired.join('+');
    const engineFailures: Array<{ engine: string; message: string }> = [];
    let free: StageResult<SearchOutput>;
    const articles = new Set(coreResult.data.results.filter(isPartialIndexRow).map((r) => canonicalResultUrl(r.url).key));

    if (fired.length === 0) {
      log.debug('no fallback signal fired; returning core result');
      free = {
        ok: true,
        data: { ...coreResult.data, fallback_signal: null },
      };
    } else if (!this.searxngAvailable) {
      // D1 degrade: a signal fired but the sidecar can't serve the fallback. Skip
      // it and surface a per-request, actionable warning rather than searching
      // with empty engines (which returns junk).
      log.warn('fallback signal fired but search engine sidecar unavailable; skipping fallback', {
        signals: fired,
      });
      const data: SearchOutput = { ...coreResult.data, fallback_signal: signalLabel };
      if (!data.warning) data.warning = SIDECAR_UNAVAILABLE_WARNING;
      free = { ok: true, data };
    } else {
      log.info('fallback signal fired; running searxng', { signals: fired });

      // fork: core has just asked the direct engines. Asking them again here
      // doubled their load and got nothing new, so the fallback is the sidecar
      // alone, unless the caller named engines or the sidecar is not in the pool.
      const sidecar = (ctx.engines ?? []).filter((e) => e.name === 'searxng');
      const fallbackContext = {
        ...callContext,
        engineFailures,
        ...(sidecar.length > 0 && !freeInput.search_engines?.length && { engines: sidecar }),
      };

      let searxngResult: StageResult<SearchOutput>;
      try {
        searxngResult = await this.searxng.search(freeInput, fallbackContext);
      } catch (err) {
        log.warn('searxng fallback threw; returning core result', {
          error: String(err),
          signals: fired,
        });
        free = this.withFallback({ ...coreResult.data, fallback_signal: signalLabel }, true, engineFailures);
        return this.runPaidStep(input, free, callContext, start, engineFailures, articles);
      }

      if (!searxngResult.ok) {
        log.warn('searxng fallback failed; returning core result', {
          error: searxngResult.error,
          reason: searxngResult.error_reason,
          signals: fired,
        });
      } else {
        for (const row of searxngResult.data.results) articles.delete(canonicalResultUrl(row.url).key);
      }
      free = await this.mergeFallback(
        coreResult.data,
        searxngResult,
        signalLabel,
        callContext,
        input,
        start,
        engineFailures,
      );
    }

    return this.runPaidStep(input, free, callContext, start, engineFailures, articles);
  }
}
