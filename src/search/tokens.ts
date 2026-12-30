import { encode as encodeRaw, decode } from 'gpt-tokenizer';

export const TRUNC_MARKER = '\n\n[... content truncated]';
// fork: exported so a caller can budget the marker when it adds one itself.
export const MARKER_TOKEN_BUDGET = 6;

// fork: a page may spell a control token such as `<|im_start|>` (model cards do).
// The tokenizer refuses those by default, which failed the whole fetch; here
// they are ordinary text.
const PLAIN_TEXT = { disallowedSpecial: new Set<string>() };
const encode = (text: string): number[] => encodeRaw(text, PLAIN_TEXT);

export function countTokens(text: string): number {
  if (!text) return 0;
  return encode(text).length;
}

function commonPrefixLength(a: string, b: string): number {
  const max = Math.min(a.length, b.length);
  let i = 0;
  while (i < max && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

// fork: how many leading characters of `text` to keep under `maxTokens`, with
// room for the marker, or null when the whole text fits. Boundary preference
// is sentence > paragraph > heading within the last 30% of the budget. The
// kept prefix is always a true prefix of `text`: a cut inside a multi-byte
// character or a surrogate pair is backed off.
export function tokenCutPoint(text: string, maxTokens: number): number | null {
  const tokens = encode(text);
  if (tokens.length <= maxTokens) return null;

  const budget = Math.max(0, maxTokens - MARKER_TOKEN_BUDGET);
  let head = decode(tokens.slice(0, budget));
  if (!text.startsWith(head)) head = head.slice(0, commonPrefixLength(head, text));
  if (head.length > 0) {
    const last = head.charCodeAt(head.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) head = head.slice(0, -1);
  }

  const threshold = head.length * 0.7;
  const lastSentence = Math.max(
    head.lastIndexOf('. '),
    head.lastIndexOf('.\n'),
    head.lastIndexOf('? '),
    head.lastIndexOf('! '),
  );
  if (lastSentence > threshold) return lastSentence + 1;
  const lastPara = head.lastIndexOf('\n\n');
  if (lastPara > threshold) return lastPara;
  const lastHeading = head.lastIndexOf('\n#');
  if (lastHeading > threshold) return lastHeading;
  return head.length;
}

// Token-budget truncation. Prefer sentence > paragraph > section boundary
// within the last 30% of the budget. Falls back to a hard token cut + marker.
// Caveat: gpt-tokenizer uses cl100k-base (OpenAI). Counts on Claude/Gemini/
// Llama may drift ~5-15%. Treat as approximation; we are not billing.
export function truncateByTokens(text: string, maxTokens: number): string {
  if (maxTokens <= 0) return TRUNC_MARKER.trim();
  if (!text) return '';
  const cut = tokenCutPoint(text, maxTokens);
  if (cut === null) return text;
  return text.slice(0, cut) + TRUNC_MARKER;
}
