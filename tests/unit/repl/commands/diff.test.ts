import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { DiffOutput, StageResult } from '../../../../src/types.js';
import type { ReplDeps } from '../../../../src/repl/commands/types.js';

vi.mock('../../../../src/tools/diff.js', () => ({
  handleDiff: vi.fn(),
}));
vi.mock('../../../../src/tools/fetch.js', () => ({
  handleFetch: vi.fn(),
}));

import { handleDiff } from '../../../../src/tools/diff.js';
import { handleFetch } from '../../../../src/tools/fetch.js';
import { executeDiff } from '../../../../src/repl/commands/diff.js';

function deps(): ReplDeps {
  return {
    router: {} as ReplDeps['router'],
    engines: [],
    backendStatus: {} as ReplDeps['backendStatus'],
  };
}

const okDiff: StageResult<DiffOutput> = {
  ok: true,
  data: { changed: true, unified_diff: '--- a\n+++ b\n', summary: undefined },
};

describe('executeDiff', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('returns a usage error when no url and no inline markdown', async () => {
    const result = await executeDiff({ command: 'diff', positional: [], flags: {} }, deps());
    expect(result.error).toContain('Usage');
    expect(handleDiff).not.toHaveBeenCalled();
  });

  it('one-shot diff <url> delegates cached old.url versus live new resolution', async () => {
    vi.mocked(handleDiff).mockResolvedValue(okDiff);
    const d = deps();

    const result = await executeDiff(
      { command: 'diff', positional: ['https://example.com'], flags: {} },
      d,
    );

    expect(handleFetch).not.toHaveBeenCalled();
    expect(handleDiff).toHaveBeenCalledWith(
      { old: { url: 'https://example.com' } },
      d.router,
    );
    expect(result).toEqual(okDiff.data);
  });

  it('passes --output and --granularity through', async () => {
    vi.mocked(handleDiff).mockResolvedValue(okDiff);
    const d = deps();

    await executeDiff(
      { command: 'diff', positional: ['https://example.com'], flags: { output: 'summary', granularity: 'word' } },
      d,
    );
    expect(handleDiff).toHaveBeenCalledWith(
      expect.objectContaining({ output: 'summary', granularity: 'word' }),
      d.router,
    );
  });

  it('inline mode: --old and --new markdown skip the live fetch', async () => {
    vi.mocked(handleDiff).mockResolvedValue(okDiff);
    const d = deps();
    const result = await executeDiff(
      { command: 'diff', positional: [], flags: { old: 'old text', new: 'new text' } },
      d,
    );
    expect(handleFetch).not.toHaveBeenCalled();
    expect(handleDiff).toHaveBeenCalledWith(
      {
        old: { markdown: 'old text' },
        new: { markdown: 'new text' },
      },
      d.router,
    );
    expect(result).toEqual(okDiff.data);
  });

  it('surfaces a live fetch failure returned by handleDiff as a diff error envelope', async () => {
    vi.mocked(handleDiff).mockResolvedValue({
      ok: false, error: 'fetch_failed', error_reason: 'network down', stage: 'diff',
    });
    const result = await executeDiff(
      { command: 'diff', positional: ['https://example.com'], flags: {} },
      deps(),
    );
    expect(result.error).toContain('network down');
    expect(handleFetch).not.toHaveBeenCalled();
  });

  it('surfaces a handleDiff failure as an error envelope', async () => {
    vi.mocked(handleDiff).mockResolvedValue({
      ok: false, error: 'cache_miss', error_reason: 'No cached content', stage: 'diff',
    });
    const result = await executeDiff(
      { command: 'diff', positional: ['https://example.com'], flags: {} },
      deps(),
    );
    expect(result.error).toContain('No cached content');
  });

  it('handles thrown exceptions', async () => {
    vi.mocked(handleDiff).mockRejectedValue(new Error('boom'));
    const result = await executeDiff(
      { command: 'diff', positional: ['https://example.com'], flags: {} },
      deps(),
    );
    expect(result.error).toContain('boom');
  });
});
