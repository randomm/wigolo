import { describe, it, expect, afterEach } from 'vitest';
import { V1Extractor } from '../../../src/extraction/v1/extract-provider.js';
import { registerSiteExtractor, _resetSiteExtractorsForTest } from '../../../src/extraction/v1/site-extractors.js';
import { extractLinkDetails } from '../../../src/extraction/markdown.js';
import { rawExtraction, wasMangledRow } from '../../../src/extraction/raw-body.js';

const extractor = new V1Extractor();
const extract = (body: string, contentType: string | undefined, url = 'https://files.example/data') =>
  extractor.extract(body, url, { contentType });

const PYTHON = 'def my_fn(a, b):\n    # add *both*\n    return [1, 2]\n';

describe('machine-readable bodies are returned as served', () => {
  it.each([
    ['application/json', '{"a_b": [1, 2], "u": "https://x.example/?a=1&copy=2"}'],
    ['application/json; charset=utf-8', '[]'],
    ['application/vnd.api+json', '{"l": "[t](/rel)"}'],
    ['application/ld+json', '{\n  "n": "*x*"\n}\n'],
  ])('%s keeps its text, in a json fence', async (type, body) => {
    const { markdown, extractor: used } = await extract(body, type);
    expect(used).toBe('raw');
    expect(markdown.startsWith('```json\n')).toBe(true);
    expect(markdown.slice('```json\n'.length, -'\n```'.length)).toBe(body.replace(/\n$/, ''));
    expect(JSON.parse(markdown.slice(8, -4))).toEqual(JSON.parse(body));
  });

  it('keeps the lines and indentation of source code served as text/plain', async () => {
    const r = await extract(PYTHON, 'text/plain; charset=utf-8', 'https://raw.example/repo/main/tool.py');
    expect(r.markdown).toBe('```py\n' + PYTHON + '```');
    expect(r.title).toBe('tool.py');
  });

  it.each([
    ['text/x-python', 'https://x.example/f', 'py', PYTHON],
    ['application/javascript', 'https://x.example/f', 'js', 'const a = b < c;\n'],
    ['text/yaml', 'https://x.example/f', 'yaml', 'a:\n  - b_c\n'],
    ['application/yaml', 'https://x.example/f', 'yaml', 'a:\n  - b_c\n'],
    ['text/csv', 'https://x.example/f', 'csv', 'a_b,c\n1,2\n'],
    ['application/xml', 'https://x.example/f', 'xml', '<?xml version="1.0"?>\n<r><a id="1">x</a></r>\n'],
    ['text/plain', 'https://x.example/Dockerfile', 'dockerfile', 'FROM x\nRUN a_b\n'],
    ['application/octet-stream', 'https://x.example/f.rs', 'rs', 'fn f() -> Vec<u8> {}\n'],
    ['video/mp2t', 'https://x.example/f.ts', 'ts', 'const a: Array<number> = [];\n'],
  ])('%s at %s gets a %s fence', async (type, url, lang, body) => {
    expect((await extract(body, type, url)).markdown).toBe('```' + lang + '\n' + body + '```');
  });

  it.each([
    ['text/plain', 'https://x.example/App.vue', 'vue', '<script setup>\nconst a_b = 1\n</script>\n\n<template><p>x</p></template>\n'],
    ['application/octet-stream', 'https://x.example/App.svelte', 'svelte', '<!-- c -->\n<style>\np { color: red }\n</style>\n'],
    ['text/plain', 'https://x.example/doc.mdx', null, '<script>\nlet a_b\n</script>\n\n# Title\n'],
    ['', 'https://x.example/App.vue', 'vue', '<script>\nlet a_b\n</script>\n'],
    ['', 'https://x.example/a.py', 'py', PYTHON],
    [undefined, 'https://x.example/README.md', null, '# T_x\n\n- a\n- b\n'],
    ['application/vnd.oai.openapi+yaml', 'https://x.example/f', 'yaml', 'a:\n  - b_c\n'],
    ['application/x-ruby', 'https://x.example/f', 'rb', 'def a_b\nend\n'],
    ['application/x-perl', 'https://x.example/f', 'pl', 'my $a_b;\n'],
    ['application/x-httpd-php', 'https://x.example/f', 'php', '<?php\n$a_b = 1;\n'],
    ['application/x-tex', 'https://x.example/f', 'tex', '\\section{a_b}\nx\n'],
    ['application/x-python-code', 'https://x.example/f', 'py', PYTHON],
    ['', 'https://x.example/a.php', 'php', '<?php\n$a_b = 1;\n'],
  ])('%s at %s keeps its text', async (type, url, lang, body) => {
    expect((await extract(body, type, url)).markdown).toBe(lang === null ? body : '```' + lang + '\n' + body + '```');
  });

  it.each([
    ['text/html, text/html; charset=utf-8', 'https://x.example/f', '<h1>Real page</h1>'],
    ['text/plain', 'https://x.example/a.vue', '<!doctype html><html><body><h1>Real page</h1><p>Text.</p></body></html>'],
    ['', 'https://x.example/a.php', '<div><h1>Real page</h1><p>Text.</p></div>'],
    ['text/plain', 'https://x.example/a.php', '<head></head><h1>Real page</h1><p>Text.</p>'],
  ])('type "%s" at %s is still a page', async (type, url, body) => {
    const r = await extract(body, type, url);
    expect(r.extractor).not.toBe('raw');
    expect(r.markdown).toContain('Real page');
  });

  it('returns Markdown and prose without a fence, and lists Markdown links as absolute', async () => {
    const md = '# Tool_x\n\n- item one\n- <think> tag\n\n![logo](logo.png)\n\n[guide](docs/a.md)\n\n```py\nx = 1\n```\n';
    const r = await extract(md, 'text/markdown', 'https://raw.example/repo/README.md');
    expect(r.markdown).toBe(md);
    expect(r.title).toBe('Tool_x');
    expect(r.links).toEqual(['https://raw.example/repo/docs/a.md']);
    expect((await extract(md, 'text/plain', 'https://raw.example/repo/README.md')).markdown).toBe(md);

    const txt = 'User-agent: *\nDisallow: /a_b\n';
    expect((await extract(txt, 'text/plain', 'https://x.example/robots.txt')).markdown).toBe(txt);
  });

  it('fences a body that holds backtick fences with a longer one', async () => {
    const body = JSON.stringify({ md: '```js\nx\n```` y' }, null, 1);
    const { markdown } = await extract(body, 'application/json');
    expect(markdown).toBe('`````json\n' + body + '\n`````');
  });

  it('takes a body without a content type for JSON only when it parses', async () => {
    expect((await extract('{"a_b":[1]}', '')).markdown).toBe('```json\n{"a_b":[1]}\n```');
    expect((await extract('{"a_b":[1]}', undefined)).extractor).toBe('raw');
    expect((await extract('<p>Hello there</p>', '')).extractor).not.toBe('raw');
  });

  it('reads the text out of the page a browser shows for a non-HTML response', async () => {
    const body = '{"u":"?a=1&copy=2","t":"<b>","l":"[t](/rel)"}';
    const escaped = body.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const view = '<html><head><meta name="color-scheme" content="light dark"><meta charset="utf-8"></head><body><pre>'
      + escaped + '</pre><div class="json-formatter-container"></div></body></html>';
    expect((await extract(view, 'application/json')).markdown).toBe('```json\n' + body + '\n```');
  });

  it.each([
    ['text/plain', '<!DOCTYPE html>\n<html><body><h1>Real page</h1><p>Some text here.</p></body></html>'],
    ['text/plain', '\n<!-- a --><!-- b -->\n<html><body><h1>Real page</h1><p>Some text here.</p></body></html>'],
    ['application/xhtml+xml', '<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Real page</h1><p>Text.</p></body></html>'],
    ['application/xml', '<?xml version="1.0"?>\n<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Real page</h1></body></html>'],
    ['text/html', '<h1>Real page</h1>'],
  ])('still extracts HTML served as %s', async (type, body) => {
    const r = await extract(body, type);
    expect(r.extractor).not.toBe('raw');
    expect(r.markdown).toContain('Real page');
    expect(r.markdown).not.toContain('<h1>');
  });

  it('detects HTML after many comments without backtracking', async () => {
    const start = Date.now();
    await extract('<!--a-->'.repeat(5000) + 'x', 'text/plain');
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it('keeps feed entries and their links', async () => {
    const feed = '<?xml version="1.0"?>\n<rss version="2.0"><channel><item><title>One</title><link>https://x.example/1</link></item></channel></rss>\n';
    expect((await extract(feed, 'application/rss+xml')).markdown).toBe('```xml\n' + feed + '```');
  });

  it('applies the caller section and length limits', async () => {
    const md = '# A\n\none\n\n# B\n\ntwo\n';
    const opts = { contentType: 'text/markdown' };
    expect((await extractor.extract(md, 'https://x.example/a.md', { ...opts, section: 'B' })).markdown).toBe('# B\n\ntwo\n');
    expect((await extractor.extract(md, 'https://x.example/a.md', { ...opts, maxChars: 5 })).markdown).toBe(md.slice(0, 5));
  });

  describe('with a plugin', () => {
    afterEach(() => _resetSiteExtractorsForTest());

    it('lets a plugin that claims the address read the body first', async () => {
      registerSiteExtractor({
        name: 'api',
        canHandle: (url) => url.includes('api.example'),
        extract: (body) => body === '{}' ? null
          : { title: 'P', markdown: 'from plugin', metadata: {}, links: [], images: [], extractor: 'site-specific' },
      });
      expect((await extract('{"a":1}', 'application/json', 'https://api.example/x')).markdown).toBe('from plugin');
      expect((await extract('{}', 'application/json', 'https://api.example/x')).markdown).toBe('```json\n{}\n```');
    });
  });
});

describe('wasMangledRow', () => {
  it.each([
    ['https://x.example/api', '{"a":1}'],
    ['https://x.example/a.py', 'import os'],
    ['https://x.example/README.md', '<p align="center">logo</p>\n\n# Tool'],
    ['https://x.example/feed', '<?xml version="1.0"?><rss>'],
    ['https://x.example/notes', 'plain words'],
    ['https://x.example/App.vue', '<script setup>\nlet a'],
    ['https://x.example/App.svelte', '<style>\np {}'],
    ['https://x.example/a.md', '<script>\nlet a\n</script>\n# T'],
  ])('drops %s starting %s', (url, body) => expect(wasMangledRow(url, body)).toBe(true));

  it.each([
    ['https://x.example/', '<!doctype html><html>'],
    ['https://x.example/a.md', '<html><body>rendered</body></html>'],
    ['https://x.example/old', '<h1>No html tag</h1><p>but a page</p>'],
    ['https://x.example/a.php', '<div>page</div>'],
    ['https://x.example/b.php', '<script>x</script><div>page</div>'],
    ['https://x.example/a.vue', '<!DOCTYPE html><html>'],
    ['https://x.example/warn', 'Notice: x <html><body>page</body></html>'],
    ['https://x.example/a.pdf', ''],
  ])('keeps %s starting %s', (url, body) => expect(wasMangledRow(url, body)).toBe(false));
});

describe('hostile text bodies', () => {
  it.each([
    ['image openings', '!['.repeat(400_000)],
    ['linked image openings', '[!['.repeat(400_000)],
    ['spaces inside a destination', `[a](<x${' '.repeat(400_000)}y>)`],
    ['unclosed links', '[a]('.repeat(400_000)],
  ])('reads links in bounded time: %s', (_name, attack) => {
    const text = `# Title\n[ok](/a)\n${attack}`;
    const started = performance.now();
    const out = rawExtraction({ text, lang: null }, 'https://example.com/a.md');
    extractLinkDetails(text);
    expect(performance.now() - started).toBeLessThan(5000);
    expect(out.links[0]).toBe('https://example.com/a');
    expect(out.markdown).toBe(text);
  });

  it('caps the links it resolves against a long address', () => {
    const text = Array.from({ length: 200_000 }, (_, i) => `[](${i})`).join('');
    const out = rawExtraction({ text, lang: null }, `https://example.com/${'p'.repeat(8000)}/a.md`);
    expect(out.links).toHaveLength(5000);
    expect(out.markdown).toBe(text);
  });
});
