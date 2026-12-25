// fork: caller credentials must not survive origin or security-scope changes on redirects.

export function isCredentialHeader(name: string): boolean {
  // Broad on purpose: dropping a harmless header costs little, forwarding a secret does not.
  return /auth|cookie|token|secret|session|passw|credential|signature|api[-_]?key|key$/i.test(name);
}

export function stripCredentialHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!headers) return headers;
  const out = { ...headers };
  for (const name of Object.keys(out)) {
    if (isCredentialHeader(name)) delete out[name];
  }
  return out;
}

export function shouldStripCredentialsOnRedirect(from: string, to: string): boolean {
  try {
    const previous = new URL(from);
    const next = new URL(to);
    if (previous.hostname !== next.hostname) return true;
    if (previous.port !== next.port) return true;
    // A same-host scheme upgrade keeps credentials; a downgrade does not.
    return previous.protocol === 'https:' && next.protocol === 'http:';
  } catch {
    return true;
  }
}
