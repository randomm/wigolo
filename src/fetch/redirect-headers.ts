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

// fork: every caller-supplied header (not only the credential-looking ones) is for the origin the
// caller asked for. A hop to any other origin sends none of them.
// The same origin keeps them. So does one hop that only upgrades http to https on the same host and
// default (or unchanged) port. Anything else, including a www/apex change, drops them.
export function headersForHop(
  askedUrl: string,
  hopUrl: string,
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!headers) return headers;
  try {
    const asked = new URL(askedUrl);
    const hop = new URL(hopUrl);
    if (asked.origin === hop.origin) return headers;
    const port = (u: URL) => u.port || (u.protocol === 'https:' ? '443' : '80');
    const sameHostUpgrade =
      asked.hostname === hop.hostname &&
      asked.protocol === 'http:' &&
      hop.protocol === 'https:' &&
      (port(asked) === port(hop) || (port(asked) === '80' && port(hop) === '443'));
    return sameHostUpgrade ? headers : {};
  } catch {
    return {};
  }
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
