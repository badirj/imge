"""Secret scrubbing. Mirrors src/security.ts so both SDKs mask the same things."""

from __future__ import annotations

import re
from typing import Any, Iterable

MASK = "••••"

_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"([?&](?:X-Amz-[\w-]+|X-Goog-[\w-]+|Signature|signature|sig|signingKey|signing_key|Policy|Key-Pair-Id|jwt|token|access_token|auth|apiKey|api_key|key|secret|password)=)[^&#\s\"'<>]+"), r"\1" + MASK),
    (re.compile(r"\b(Bearer|Basic)\s+[\w.~+/=-]{8,}"), r"\1 " + MASK),
    (re.compile(r"\b(sk-(?:ant-|proj-)?|bb_live_|bb_test_|sk_live_|sk_test_|bu_|ghp_|gho_|github_pat_|xox[abp]-|AIza)[\w-]{12,}"), r"\1" + MASK),
    (re.compile(r"\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}"), MASK),
    (re.compile(r"((?:\"|\b)(?:api[_-]?key|apikey|x-api-key|x-bb-api-key|x-browser-use-api-key|authorization|cookie|set-cookie|password|passwd|secret|client_secret|access_token|refresh_token|session_token)\"?\s*[:=]\s*\"?)([^\s\",;}&]+)", re.I), r"\1" + MASK),
    (re.compile(r"(\b[a-z][\w+.-]*://)[^\s/:@\"']+:[^\s/@\"']+@", re.I), r"\1" + MASK + "@"),
]
_SECRET_KEY = re.compile(r"^(api[_-]?key|apikey|authorization|cookie|password|secret|token|access_token|refresh_token|signingKey|signing_key)$", re.I)


def scrub_text(text: str, known: Iterable[str] = ()) -> str:
    for secret in sorted({s for s in known if s and len(s) >= 4}, key=len, reverse=True):
        text = text.replace(secret, MASK)
    for pattern, replacement in _PATTERNS:
        text = pattern.sub(replacement, text)
    return text


def scrub(value: Any, known: Iterable[str] = ()) -> Any:
    secrets = list(known)
    if isinstance(value, str):
        return scrub_text(value, secrets)
    if isinstance(value, list):
        return [scrub(item, secrets) for item in value]
    if isinstance(value, dict):
        return {k: (MASK if isinstance(v, str) and _SECRET_KEY.match(str(k)) else scrub(v, secrets)) for k, v in value.items()}
    return value
