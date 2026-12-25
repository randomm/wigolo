// force_refresh on the agent tool: validated as a boolean and passed through the
// pipeline to the executor, which skips the enrichment cache read.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SmartRouter } from '../../../src/fetch/router.js';

const { executeAgentPlanMock } = vi.hoisted(() => ({ executeAgentPlanMock: vi.fn() }));
vi.mock('../../../src/agent/executor.js', () => ({
  executeAgentPlan: executeAgentPlanMock,
  agentSourcesToSearchResults: vi.fn(() => []),
  scoreAndFilterSources: vi.fn(),
}));
vi.mock('../../../src/agent/planner.js', () => ({
  planExecution: vi.fn(async () => ({
    searches: [], urls: [], notes: '', samplingUsed: false,
  })),
}));

import { handleAgent } from '../../../src/tools/agent.js';
import { runAgentPipeline } from '../../../src/agent/pipeline.js';

const router = {} as SmartRouter;

beforeEach(() => {
  executeAgentPlanMock.mockReset();
  executeAgentPlanMock.mockResolvedValue({ sources: [], steps: [] });
});

describe('agent force_refresh validation', () => {
  it('rejects a non-boolean force_refresh', async () => {
    const res = await handleAgent(
      { prompt: 'latest news', force_refresh: 'yes' as unknown as boolean },
      [],
      router,
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toBe('invalid_input');
      expect(res.error_reason).toMatch(/force_refresh/);
    }
  });

  it('accepts a boolean force_refresh', async () => {
    const res = await handleAgent({ prompt: 'latest news', force_refresh: true }, [], router);
    expect(res.ok).toBe(true);
  });
});

describe('agent pipeline force_refresh wiring', () => {
  it('hands force_refresh and the schema flag to the executor', async () => {
    await runAgentPipeline({ prompt: 'release notes', force_refresh: true }, [], router);
    expect(executeAgentPlanMock).toHaveBeenCalledTimes(1);
    const options = executeAgentPlanMock.mock.calls[0][6];
    expect(options).toEqual({ forceRefresh: true, schemaRequested: false });
  });

  it('flags a schema request to the executor', async () => {
    await runAgentPipeline(
      { prompt: 'prices', schema: { type: 'object', properties: {} } },
      [],
      router,
    );
    const options = executeAgentPlanMock.mock.calls[0][6];
    expect(options).toEqual({ forceRefresh: false, schemaRequested: true });
  });
});
