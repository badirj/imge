export type FieldDescriptor = { type?: string | null; autocomplete?: string | null; name?: string | null; id?: string | null; placeholder?: string | null; ariaLabel?: string | null };
const SENSITIVE_NAME = /pass(?:word|code|wd)?|card[ _-]?(?:number|num|no|expiry|exp|cvc|cvv)|credit[ _-]?card|cc[ _-]?(?:number|num|exp|csc|cvc)|cvv|cvc|security[ _-]?code|expir(?:y|ation)|exp[ _-]?(?:date|month|year)|mm[ _/-]?yy/i;

export function isSensitiveField(field: FieldDescriptor): boolean {
  if (field.type?.toLowerCase() === 'password') return true;
  if (/^cc(?:-|$)/i.test(field.autocomplete || '')) return true;
  return [field.name, field.id, field.placeholder, field.ariaLabel].some(value => SENSITIVE_NAME.test(value || ''));
}

export function redactText(value: string, secrets: string[]): string {
  let text = value;
  for (const secret of [...new Set(secrets)].sort((a, b) => b.length - a.length)) {
    if (secret) text = text.split(secret).join('••••');
  }
  return text.split('\n').map(line => {
    if (/^\s*-\s+(?:textbox|input|spinbutton)\b/i.test(line) && SENSITIVE_NAME.test(line)) {
      return line.replace(/(:\s*)([^\[]+?)(\s*(?:\[|$))/, (_match, before, _value, after) => `${before}••••${after}`);
    }
    return line;
  }).join('\n');
}

export function sanitizeArguments(toolName: string, args: Record<string, unknown>, sensitiveTargets: Set<string>): { arguments: Record<string, unknown>; secrets: string[] } {
  const safe = structuredClone(args);
  const secrets: string[] = [];
  if (toolName === 'browser_type' && typeof safe.text === 'string' && sensitiveTargets.has(String(safe.ref || safe.target))) {
    secrets.push(safe.text); safe.text = '••••';
  }
  if (toolName === 'browser_fill_form' && Array.isArray(safe.fields)) {
    for (const field of safe.fields as Record<string, unknown>[]) {
      if (!field || typeof field !== 'object') continue;
      const descriptor: FieldDescriptor = { name: String(field.name || ''), type: String(field.type || ''), id: String(field.id || ''), placeholder: String(field.placeholder || '') };
      if (isSensitiveField(descriptor) || sensitiveTargets.has(String(field.target || field.ref || ''))) {
        if (typeof field.value === 'string') { secrets.push(field.value); field.value = '••••'; }
      }
    }
  }
  return { arguments: safe, secrets };
}

// Patterns for credentials that must never reach a trace file, whatever field they appear in.
const SECRET_PATTERNS: [RegExp, string][] = [
  // Query parameters of signed URLs and tokens in URLs (S3/CloudFront signatures, JWTs, API keys).
  [/([?&](?:X-Amz-[\w-]+|X-Goog-[\w-]+|Signature|signature|sig|signingKey|signing_key|Policy|Key-Pair-Id|jwt|token|access_token|auth|apiKey|api_key|key|secret|password)=)[^&#\s"'<>]+/g, '$1••••'],
  [/\b(Bearer|Basic)\s+[\w.~+/=-]{8,}/g, '$1 ••••'],
  [/\b(sk-(?:ant-|proj-)?|bb_live_|bb_test_|sk_live_|sk_test_|bu_|ghp_|gho_|github_pat_|xox[abp]-|AIza)[\w-]{12,}/g, '$1••••'],
  [/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, '••••'],
  [/((?:"|\b)(?:api[_-]?key|apikey|x-api-key|x-bb-api-key|x-browser-use-api-key|authorization|cookie|set-cookie|password|passwd|secret|client_secret|access_token|refresh_token|session_token)"?\s*[:=]\s*"?)([^\s",;}&]+)/gi, '$1••••'],
  // Credentials inside a URL: wss://user:pass@host.
  [/(\b[a-z][\w+.-]*:\/\/)[^\s/:@"']+:[^\s/@"']+@/gi, '$1••••@'],
];

export function scrubSecrets(text: string, known: Iterable<string> = []): string {
  let value = redactText(text, [...known].filter(secret => secret.length >= 4));
  for (const [pattern, replacement] of SECRET_PATTERNS) value = value.replace(pattern, replacement);
  return value;
}

// Applies scrubSecrets to every string inside a JSON-like value.
export function scrubValue<T>(value: T, known: Iterable<string> = []): T {
  const secrets = [...known];
  const visit = (item: unknown): unknown => {
    if (typeof item === 'string') return scrubSecrets(item, secrets);
    if (Array.isArray(item)) return item.map(visit);
    if (item && typeof item === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, inner] of Object.entries(item)) {
        out[key] = /^(api[_-]?key|apikey|authorization|cookie|password|secret|token|access_token|refresh_token|signingKey|signing_key)$/i.test(key) && typeof inner === 'string' ? '••••' : visit(inner);
      }
      return out;
    }
    return item;
  };
  return visit(value) as T;
}
