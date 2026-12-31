// fork: bodies that are not HTML (JSON, source code, Markdown, plain text, XML,
// CSV, YAML) are returned as the server sent them. The HTML extractor collapsed
// their line breaks, escaped their punctuation and decoded `&copy` inside URLs.

import type { CachedContent, ExtractionResult } from '../types.js';
import { extractLinksAndImages, longestBacktickRun } from './markdown.js';

export interface RawBody {
  /** The body as served, or the text a browser wrapped in its plain-text viewer. */
  text: string;
  /** Language for the code fence. `null` means prose or Markdown: no fence. */
  lang: string | null;
}

// A document that opens like HTML, whatever its content type says. XHTML counts.
const HTML_START =
  /^\uFEFF?\s*(?:<\?xml[^>]*\?>\s*|<!--(?:(?!-->)[\s\S])*-->\s*)*<(?:!doctype\s+html|html|head|body|title|meta|link|script|style|base)\b/i;
// The stricter test for a file whose name says it is code or prose: a Vue,
// Svelte or MDX file may open with <script> or <style>.
const HTML_DOCUMENT = /^\uFEFF?\s*(?:<\?xml[^>]*\?>\s*|<!--(?:(?!-->)[\s\S])*-->\s*)*<(?:!doctype\s+html|html)\b/i;
// These names also belong to pages that a server runs and answers with HTML.
const SERVER_PAGE_LANGUAGES = new Set(['php', 'pl']);

const PROSE_EXTENSIONS = new Set(['md', 'markdown', 'mdx', 'rst', 'txt', 'text', 'adoc', 'org', 'log']);
const CODE_EXTENSIONS = new Set([
  'json', 'jsonl', 'ndjson', 'yaml', 'toml', 'ini', 'xml', 'csv', 'tsv', 'sql', 'graphql', 'proto',
  'py', 'pyi', 'ipynb', 'js', 'jsx', 'ts', 'tsx', 'vue', 'svelte', 'css', 'scss', 'less',
  'c', 'cpp', 'cs', 'go', 'rs', 'java', 'kt', 'scala', 'swift', 'm', 'rb', 'php', 'pl', 'lua', 'r', 'jl',
  'ex', 'exs', 'erl', 'hs', 'ml', 'clj', 'dart', 'zig', 'nim', 'asm', 's',
  'sh', 'fish', 'ps1', 'bat', 'dockerfile', 'makefile', 'cmake', 'gradle', 'tf', 'nix', 'diff', 'patch', 'tex',
]);
const LANGUAGE_ALIASES = new Map<string, string>(Object.entries({
  yml: 'yaml', json5: 'json', geojson: 'json', webmanifest: 'json', ipynb: 'json', cfg: 'ini', conf: 'ini',
  svg: 'xml', xsd: 'xml', xsl: 'xml', rss: 'xml', atom: 'xml',
  mjs: 'js', cjs: 'js', javascript: 'js', ecmascript: 'js', mts: 'ts', cts: 'ts', typescript: 'ts',
  python: 'py', 'python-code': 'py', ruby: 'rb', perl: 'pl', 'httpd-php': 'php', h: 'c', hpp: 'cpp', cc: 'cpp', cxx: 'cpp', hh: 'cpp', kts: 'kt',
  bash: 'sh', zsh: 'sh', shellscript: 'sh', patch: 'diff', 'comma-separated-values': 'csv', 'tab-separated-values': 'tsv',
}));

// Source files that servers send with a binary or video type (`.ts` is also a video format).
const AMBIGUOUS_TYPES = new Set(['application/octet-stream', 'binary/octet-stream', 'video/mp2t']);
// `application/*` types that are text. JSON and XML are matched by suffix.
const TEXT_APPLICATION_TYPES = new Set([
  'javascript', 'ecmascript', 'typescript', 'yaml', 'toml', 'sql', 'graphql', 'sh', 'shellscript', 'python',
  'ndjson', 'jsonl', 'csv', 'ruby', 'perl', 'php', 'httpd-php', 'tex', 'python-code',
]);

function lastSegment(url: string): string {
  try {
    const name = new URL(url).pathname.split('/').pop() ?? '';
    try {
      return decodeURIComponent(name);
    } catch {
      return name;
    }
  } catch {
    return '';
  }
}

/** Language by file name, `null` for prose, `undefined` when the name says nothing. */
function languageFromUrl(url: string): string | null | undefined {
  const name = lastSegment(url).toLowerCase();
  // `Dockerfile` and `Makefile` have no extension: the name is the language.
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : name;
  if (name.includes('.') && PROSE_EXTENSIONS.has(ext)) return null;
  const lang = LANGUAGE_ALIASES.get(ext) ?? ext;
  if (!CODE_EXTENSIONS.has(lang)) return undefined;
  return name.includes('.') || ext === 'dockerfile' || ext === 'makefile' ? lang : undefined;
}

/** Whether the name alone says that a body is a file, not a page. */
function namesFile(url: string): boolean {
  const lang = languageFromUrl(url);
  return lang !== undefined && !SERVER_PAGE_LANGUAGES.has(lang ?? '');
}

function opensAsHtml(text: string, url: string): boolean {
  return (namesFile(url) ? HTML_DOCUMENT : HTML_START).test(text);
}

function parsesAsJson(text: string, containersOnly: boolean): boolean {
  if (containersOnly && !/^\uFEFF?\s*[[{]/.test(text)) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function mimeType(contentType: string | undefined): string {
  // A header sent twice arrives as `text/html, text/html; charset=utf-8`.
  return (contentType ?? '').split(/[;,]/)[0].trim().toLowerCase();
}

const BINARY = /[\0\uFFFD]/;

function languageOf(text: string, mime: string, url: string): string | null | undefined {
  if (mime === '') {
    if (parsesAsJson(text, false)) return 'json';
    const known = namesFile(url) || /^\s*<\?php\b/i.test(text);
    return known && !BINARY.test(text) ? languageFromUrl(url) : undefined;
  }
  if (AMBIGUOUS_TYPES.has(mime)) {
    // Undecodable bytes mean a real binary; it stays on the old path.
    return BINARY.test(text) ? undefined : languageFromUrl(url);
  }

  const [type, subtype = ''] = mime.split('/');
  if (subtype === 'html' || subtype === 'xhtml+xml' || subtype === 'xhtml') return undefined;
  if (subtype === 'json' || subtype.endsWith('+json')) return 'json';
  if (subtype.endsWith('+yaml')) return 'yaml';
  if (subtype === 'xml' || subtype.endsWith('+xml')) return 'xml';

  const bare = subtype.replace(/^(?:x-|vnd\.)/, '');
  if (type === 'application') {
    return TEXT_APPLICATION_TYPES.has(bare) ? LANGUAGE_ALIASES.get(bare) ?? bare : undefined;
  }
  if (type !== 'text') return undefined;
  if (bare === 'markdown') return null;

  // text/plain and friends: the file name, then the body, decide on a fence.
  const byName = languageFromUrl(url);
  if (byName !== undefined) return byName;
  if (parsesAsJson(text, true)) return 'json';
  if (bare === 'plain') return null;
  const lang = LANGUAGE_ALIASES.get(bare) ?? bare;
  return CODE_EXTENSIONS.has(lang) ? lang : null;
}

// Chromium shows a non-HTML response as one <pre> in a generated page. All
// markup in it is escaped, so a real `<` inside means it is some other page.
const BROWSER_TEXT_VIEW =
  /^<html><head>(?:<meta[^>]*>)*<\/head><body><pre[^>]*>([^<]*)<\/pre>(?:<div class="json-formatter-container"><\/div>)?<\/body><\/html>\s*$/;
const VIEW_ENTITIES: Record<string, string> = { '&lt;': '<', '&gt;': '>', '&nbsp;': '\u00A0', '&amp;': '&' };

function unwrapBrowserView(body: string): string {
  const view = BROWSER_TEXT_VIEW.exec(body);
  return view ? view[1].replace(/&(?:lt|gt|nbsp|amp);/g, (e) => VIEW_ENTITIES[e]) : body;
}

/** The body to return verbatim, or `null` when it is HTML (or unknown) and needs the extractor. */
export function detectRawBody(body: string, contentType: string | undefined, url: string): RawBody | null {
  const mime = mimeType(contentType);
  if (mime === 'text/html') return null;
  const text = mime === '' ? body : unwrapBrowserView(body);
  if (opensAsHtml(text, url)) return null;
  const lang = languageOf(text, mime, url);
  return lang === undefined ? null : { text, lang };
}

function fenced(text: string, lang: string): string {
  const fence = '`'.repeat(Math.max(3, longestBacktickRun(text) + 1));
  return `${fence}${lang}\n${text}${text.endsWith('\n') ? '' : '\n'}${fence}`;
}

// Resolving makes each short link as long as the page address, so the number is capped.
const MAX_LINKS = 5_000;

function absolute(links: string[], base: string): string[] {
  return [...new Set(links.slice(0, MAX_LINKS).map((link) => {
    if (/^(?:https?:|mailto:|tel:|javascript:|data:)/i.test(link)) return link;
    try {
      return new URL(link, base).href;
    } catch {
      return link;
    }
  }))];
}

export function rawExtraction(raw: RawBody, url: string): ExtractionResult {
  const name = lastSegment(url);
  // The first top-level heading, unless a code block comes before it.
  const heading = raw.lang === null && !/\.(?:txt|text|log)$/i.test(name)
    ? /^#[ \t]+(.+)$/m.exec(raw.text.split('```', 1)[0])?.[1].trim()
    : undefined;
  // Links are listed as absolute addresses; the text itself keeps what the file says.
  const assets = raw.lang === null ? extractLinksAndImages(raw.text) : { links: [], images: [] };
  return {
    title: heading || (name.includes('.') ? name : ''),
    markdown: raw.lang === null ? raw.text : fenced(raw.text, raw.lang),
    metadata: {},
    links: absolute(assets.links, url),
    images: absolute(assets.images, url),
    extractor: 'raw',
  };
}

/**
 * Whether a cached row written before this module existed holds text the HTML
 * extractor damaged. The row has no content type, so its address and the start
 * of the original body decide. A row that could be HTML is kept.
 */
export function wasMangledRow(url: string, bodyStart: string): boolean {
  if (bodyStart.trim() === '' || opensAsHtml(bodyStart, url)) return false;
  const lang = languageFromUrl(url);
  if (/^\s*</.test(bodyStart)) {
    // A README or a Vue file may open with a tag; so may a fragment of a real page.
    return namesFile(url) || /^\s*<(?:\?xml|\?php|rss|feed|rdf:RDF)\b/i.test(bodyStart);
  }
  return lang !== undefined || !/<(?:!doctype\s+html|html|body)\b/i.test(bodyStart);
}

const HTML_EXTRACTORS = new Set(['defuddle', 'readability', 'turndown']);

/** `wasMangledRow` for a row as the cache returns it. */
export function isMangledRow(row: Pick<CachedContent, 'url' | 'rawHtml' | 'extractorUsed' | 'rawBodies'>): boolean {
  return !row.rawBodies && HTML_EXTRACTORS.has(row.extractorUsed) && wasMangledRow(row.url, (row.rawHtml ?? '').slice(0, 4096));
}
