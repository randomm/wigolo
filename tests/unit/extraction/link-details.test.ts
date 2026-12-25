import { describe, it, expect } from 'vitest';
import { extractLinkDetails, extractLinksAndImages } from '../../../src/extraction/markdown.js';

describe('extractLinkDetails (fork: include_link_text)', () => {
  const doc = [
    '# Intro',
    'See [Alpha   docs](https://a.example/one) and [Alpha docs](https://a.example/one) again.',
    '[![Logo alt](https://a.example/logo.png)](https://b.example/home)',
    '## Code',
    '```js',
    '# not a heading',
    '[in code](https://c.example/code)',
    '```',
    'Then [After code](https://d.example/after "Title").',
    '### Deep',
    '[![](https://img.example/x.png)](https://f.example/none)',
  ].join('\n');

  it('returns the same URL set and order as extractLinksAndImages', () => {
    const details = extractLinkDetails(doc);
    expect(details.map(d => d.url)).toEqual(extractLinksAndImages(doc).links);
  });

  it('uses the first non-empty text, whitespace collapsed, with the nearest preceding heading', () => {
    const byUrl = new Map(extractLinkDetails(doc).map(d => [d.url, d]));
    expect(byUrl.get('https://a.example/one')).toEqual({
      url: 'https://a.example/one',
      text: 'Alpha docs',
      section: 'Intro',
    });
  });

  it('uses the image alt text for an image-only link', () => {
    const byUrl = new Map(extractLinkDetails(doc).map(d => [d.url, d]));
    expect(byUrl.get('https://b.example/home')?.text).toBe('Logo alt');
    expect(byUrl.get('https://f.example/none')?.text).toBe('');
  });

  it('ignores headings inside fenced code blocks', () => {
    const byUrl = new Map(extractLinkDetails(doc).map(d => [d.url, d]));
    expect(byUrl.get('https://c.example/code')).toEqual({
      url: 'https://c.example/code',
      text: 'in code',
      section: 'Code',
    });
    expect(byUrl.get('https://d.example/after')).toEqual({
      url: 'https://d.example/after',
      text: 'After code',
      section: 'Code',
    });
  });

  it('caps link text at 200 characters', () => {
    const long = 'w'.repeat(300);
    const details = extractLinkDetails(`# H\n\n[${long}](https://long.example/)`);
    expect(details[0].text.length).toBe(200);
    expect(details[0].section).toBe('H');
  });

  it('omits section when no heading precedes the link', () => {
    const details = extractLinkDetails('[top](https://top.example/)');
    expect(details).toEqual([{ url: 'https://top.example/', text: 'top' }]);
    expect('section' in details[0]).toBe(false);
  });

  it('unescapes backslash escapes in the link text', () => {
    const details = extractLinkDetails('[Price \\* 2](https://p.example/)');
    expect(details[0].text).toBe('Price * 2');
  });

  it('does not cut link text through an emoji', () => {
    const [d] = extractLinkDetails(`[${'a'.repeat(199)}\u{1F600}](https://example.com/x)`);
    expect(d.text).toBe('a'.repeat(199));
  });

  it('stays fast on a page of unclosed image brackets', () => {
    const started = Date.now();
    extractLinkDetails('[!['.repeat(40_000));
    // Seconds of regex backtracking would block every other request.
    expect(Date.now() - started).toBeLessThan(3_000);
  }, 60_000);
});
