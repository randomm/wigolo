import { truncateByTokens } from './tokens.js';

export const TRUNC_MARKER = '\n\n[... content truncated]';

// fork: a window must never end between the two halves of a surrogate pair.
// Returns the largest end <= `end` that does not split one.
export function surrogateSafeEnd(text: string, end: number): number {
  if (end <= 0) return 0;
  if (end >= text.length) return text.length;
  const code = text.charCodeAt(end - 1);
  return code >= 0xd800 && code <= 0xdbff ? end - 1 : end;
}

// fork: truncateSmartly that also reports how much of `text` it kept, so a
// caller can resume at the exact source offset without searching for the marker.
export function truncateSmartlyKept(
  text: string,
  maxChars: number,
): { text: string; kept: number; truncated: boolean } {
  if (maxChars <= 0) return { text: TRUNC_MARKER, kept: 0, truncated: true };
  if (text.length <= maxChars) return { text, kept: text.length, truncated: false };

  const cut = surrogateSafeEnd(text, maxChars);
  const head = text.slice(0, cut);
  const lastPara = head.lastIndexOf('\n\n');
  const lastHeading = head.lastIndexOf('\n#');
  const lastBreak = Math.max(lastPara, lastHeading);
  const threshold = maxChars * 0.7;
  const kept = lastBreak > threshold ? lastBreak : cut;
  return { text: head.slice(0, kept) + TRUNC_MARKER, kept, truncated: true };
}

export function truncateSmartly(text: string, maxChars: number): string {
  return truncateSmartlyKept(text, maxChars).text;
}

// max_tokens_out wins over max_chars whenever both are set. Falls back to
// truncateSmartly for chars-only budgets, and returns text unchanged when
// neither is set.
export function applyOutputBudget(
  text: string,
  opts: { maxTokensOut?: number; maxChars?: number },
): string {
  if (!text) return text;
  if (opts.maxTokensOut != null) return truncateByTokens(text, opts.maxTokensOut);
  if (opts.maxChars != null) return truncateSmartly(text, opts.maxChars);
  return text;
}
