"""Shared, bounded interpretation of GitHub HTTP throttling replies."""

import http.client
import json
import re
import time


def github_rate_limited(code, headers, response):
    """Classify throttling from headers or a bounded 403 error body, without exposing the body."""
    if code == 429:
        return True
    if code != 403:
        return False
    if headers.get("X-RateLimit-Remaining") == "0" or headers.get("Retry-After") is not None:
        return True
    try:
        raw = response.read(8193)
        row = json.loads(raw) if len(raw) <= 8192 else None
    except (OSError, ValueError, RecursionError, AttributeError, http.client.HTTPException):
        return False
    message = row.get("message") if isinstance(row, dict) else None
    return isinstance(message, str) and "rate limit" in message.lower()


def throttle_delay(code, headers, *, response=None):
    headers = headers or {}
    if not github_rate_limited(code, headers, response):
        return None
    retry = headers.get("Retry-After")
    if retry and re.fullmatch(r"[0-9]{1,10}", retry):
        return max(1, min(900, int(retry)))
    reset = headers.get("X-RateLimit-Reset", "")
    if headers.get("X-RateLimit-Remaining") == "0" and re.fullmatch(r"[0-9]{1,12}", reset):
        return max(1, min(900, int(reset) - int(time.time())))
    return 60
