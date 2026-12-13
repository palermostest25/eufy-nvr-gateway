// Deep redaction helper for logs, diagnostic exports, and commissioning state.
// Ensures no passwords, tokens, session cookies, Authorization headers, RTSP credentials,
// or PEM private keys ever leak into UI responses, downloadable diagnostics, or log files.

const SECRET_KEY_RE = /^(password|passwd|pwd|secret|token|access[_-]?token|refresh[_-]?token|api[_-]?key|cookie|authorization|session[_-]?key|private[_-]?key|eufy[_-]?password|rtsp[_-]?password|web[_-]?password)$/i;

const URL_CREDS_RE = /\b(rtsps?|https?):\/\/([^/\s:@]+):([^/\s@]+)@/gi;
const BEARER_RE = /\b(Bearer|Basic|Digest)\s+[A-Za-z0-9+/=._,-]+/gi;
const ENV_SECRET_RE = /\b(EUFY_PASSWORD|RTSP_PASSWORD|WEB_PASSWORD|TOKEN|SECRET|API_KEY)=([^\s'"]+)/gi;
const PEM_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;

export function redactString(input) {
  if (typeof input !== 'string') return input;
  return input
    .replace(PEM_RE, '[REDACTED_PRIVATE_KEY]')
    .replace(URL_CREDS_RE, '$1://[REDACTED]@')
    .replace(BEARER_RE, '$1 [REDACTED]')
    .replace(ENV_SECRET_RE, '$1=[REDACTED]');
}

export function redactObject(value, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactString(value);
  if (typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactObject(item, seen));
  }

  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SECRET_KEY_RE.test(k)) {
      out[k] = v ? '[REDACTED]' : null;
    } else {
      out[k] = redactObject(v, seen);
    }
  }
  return out;
}
