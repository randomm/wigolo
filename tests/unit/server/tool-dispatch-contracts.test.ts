import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { SmartRouter } from '../../../src/fetch/router.js';
import type { Subsystems } from '../../../src/server.js';

vi.mock('../../../src/tools/extract.js', () => ({ handleExtract: vi.fn() }));
vi.mock('../../../src/tools/diff.js', () => ({ handleDiff: vi.fn() }));
vi.mock('../../../src/watch/scheduler.js', () => ({ scheduleOverdueCheck: vi.fn() }));

const { handleExtract } = await import('../../../src/tools/extract.js');
const { handleDiff } = await import('../../../src/tools/diff.js');
const { createMcpServer } = await import('../../../src/server.js');

const router = {} as SmartRouter;
const subs = {
  searchEngines: [],
  router,
  backendStatus: {},
} as unknown as Subsystems;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(handleExtract).mockResolvedValue({
    ok: true,
    data: { data: {}, mode: 'metadata' },
  });
  vi.mocked(handleDiff).mockResolvedValue({ ok: true, data: { changed: false } });
});

describe('MCP tool dispatch contracts', () => {
  it('forwards extract execution_mode and the diff router', async () => {
    const server = createMcpServer(subs);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const extractInput = { html: '<p>x</p>', execution_mode: 'stealth' };
      await client.callTool({ name: 'extract', arguments: extractInput });
      expect(handleExtract).toHaveBeenCalledWith(extractInput, router);

      const diffInput = { old: { url: 'https://example.com' } };
      await client.callTool({ name: 'diff', arguments: diffInput });
      expect(handleDiff).toHaveBeenCalledWith(diffInput, router);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
