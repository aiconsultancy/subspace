"""Common errors and cursor pages for the loopback fixtures."""

import base64
import hashlib
import json
from datetime import datetime, timezone


class Problem(Exception):
    def __init__(self, status, detail, extensions=None):
        super().__init__(detail)
        self.status = status
        self.extensions = extensions or {}


def number(query, name, default, low=1, high=200):
    try:
        value = int(query.get(name, [str(default)])[0])
    except ValueError as error:
        raise Problem(400, f'{name} must be an integer.') from error
    if not low <= value <= high:
        raise Problem(400, f'{name} must be between {low} and {high}.')
    return value


def page(items, query, scope, maximum=200):
    limit = number(query, 'limit', 50, high=maximum)
    fingerprint = hashlib.sha256(json.dumps([scope, sorted((k, v) for k, v in query.items()
                                                        if k not in ('cursor', 'limit'))]).encode()).hexdigest()[:16]
    start = 0
    if 'cursor' in query:
        try:
            stamp, offset = base64.urlsafe_b64decode(query['cursor'][0]).decode().split(':')
            start = int(offset)
            if stamp != fingerprint or not 0 <= start <= len(items):
                raise ValueError('Invalid cursor')
        except (ValueError, UnicodeError) as error:
            raise Problem(400, 'Cursor does not belong to this list and filters.') from error
    end = start + limit
    cursor = base64.urlsafe_b64encode(f'{fingerprint}:{end}'.encode()).decode() if end < len(items) else None
    return dict(items=items[start:end], nextCursor=cursor)


def instant():
    return datetime.now(timezone.utc).isoformat(timespec='microseconds').replace('+00:00', 'Z')
