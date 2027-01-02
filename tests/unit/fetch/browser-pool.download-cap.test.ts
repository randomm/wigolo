// fork: an intercepted download above the response size limit is not read.
import { describe, it, expect } from 'vitest';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readDownloadBuffer } from '../../../src/fetch/browser-pool.js';
import { resetConfig } from '../../../src/config.js';

describe('readDownloadBuffer size cap', () => {
  it('refuses a downloaded file above the response size limit without reading it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wigolo-dl-cap-'));
    const path = join(dir, 'big.pdf');
    writeFileSync(path, Buffer.alloc(4096, 1));
    process.env.WIGOLO_MAX_RESPONSE_BYTES = '1024';
    resetConfig();
    try {
      const download = { path: async () => path } as unknown as import('playwright').Download;
      expect(await readDownloadBuffer(download, 'http://127.0.0.1/x.pdf')).toBeNull();
    } finally {
      delete process.env.WIGOLO_MAX_RESPONSE_BYTES;
      resetConfig();
    }
  });

  it('still reads a download within the limit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wigolo-dl-ok-'));
    const path = join(dir, 'small.pdf');
    writeFileSync(path, Buffer.from('%PDF-1.4 small'));
    const download = { path: async () => path } as unknown as import('playwright').Download;
    expect((await readDownloadBuffer(download, 'http://127.0.0.1/x.pdf'))?.toString()).toBe('%PDF-1.4 small');
  });
});
