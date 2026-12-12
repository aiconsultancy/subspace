"""Issue evidence and its private screenshots for the loopback fixture."""

import hashlib
import re
import uuid
from datetime import datetime, timezone
from urllib.parse import urlsplit

from subspace_api_fixture_attachments import MediaBytes, fixture_png
from subspace_api_fixture_http import Problem, page


class IssueEvidenceStore:
    def __init__(self, issues, author, now):
        self.available = True
        self.entries = {}
        self.screenshots = {}
        self.author = author
        self.seed(issues['SUB-2'], now, 'Chart pans smoothly with a cold cache',
                  'Replayed the **Fallow Reach** route after the change.',
                  ['chart-pan.png', 'frame-timing.png'],
                  pullRequestUrl='https://example.com/fixture/charts/pull/42', commitSha='a1b2c3d4')
        self.seed(issues['SUB-2'], now, 'Toolbar stays in place',
                  'The controls stayed visible while the chart refreshed.', [])
        self.seed(issues['SUB-3'], now, 'The keyboard path reaches every control',
                  'Opened the issue and navigated its controls with the keyboard.', ['keyboard-path.png'])

    def seed(self, issue, now, title, note, names, **links):
        entry = self.entry(issue['id'], now, dict(title=title, note=note, **links))
        self.entries.setdefault(issue['id'], []).append(entry)
        for name in names:
            self.add_image(entry, name, 'image/png', fixture_png())

    def entry(self, issue, now, fields):
        return dict(id=str(uuid.uuid4()), issueId=issue, media=[], title=fields['title'],
                    note=fields.get('note'), pullRequestUrl=fields.get('pullRequestUrl'),
                    commitSha=fields.get('commitSha'), createdBy=self.author, updatedBy=None,
                    relayedCrew=None, source='rest', createdAt=now, updatedAt=now, version=1, canEdit=True)

    def add_image(self, entry, name, mime, data):
        issue, evidence, media = entry['issueId'], entry['id'], str(uuid.uuid4())
        url = f'/api/v1/issues/{issue}/evidence/{evidence}/images/{media}'
        image = dict(id=media, fileName=name, contentType=mime, sizeBytes=len(data),
                     sha256=hashlib.sha256(data).hexdigest(), url=url)
        self.screenshots[issue, evidence, media] = MediaBytes(data, mime, name, True)
        entry['media'].append(image)
        return image

    def route(self, method, issue, suffix, query, handler, *, writable):
        if suffix != '/evidence' and not suffix.startswith('/evidence/'):
            return None
        if not self.available:
            return 404, None
        rows = self.entries.setdefault(issue, [])
        if method == 'GET' and suffix == '/evidence':
            return 200, page([dict(row, canEdit=writable) for row in rows], query,
                             issue + suffix, maximum=100)
        if method == 'GET':
            image = re.fullmatch(r'/evidence/([^/]+)/images/([^/]+)', suffix)
            if image and (screenshot := self.screenshots.get((issue, *image.groups()))):
                return 200, screenshot
            raise Problem(404, 'Evidence screenshot not found.')
        if not writable:
            raise Problem(403, 'You cannot change evidence on this issue.')
        return self.write(method, issue, suffix, rows, handler)

    def write(self, method, issue, suffix, rows, handler):
        now = datetime.now(timezone.utc).isoformat()
        if method == 'POST' and suffix == '/evidence':
            fields = checked_fields(handler.read_json(), create=True)
            entry = self.entry(issue, now, fields)
            rows.insert(0, entry)
            return 201, entry
        parts = suffix.split('/')[2:]
        entry = next((row for row in rows if parts and row['id'] == parts[0]), None)
        if entry is None:
            raise Problem(404, 'Evidence not found.')
        tail = parts[1:]
        if method == 'PATCH' and not tail:
            payload = handler.read_json()
            check_version(entry, payload)
            fields = checked_fields(payload)
            if any(entry[key] != value for key, value in fields.items()):
                entry.update(fields, updatedAt=now, updatedBy=self.author, version=entry['version'] + 1)
            return 200, entry
        if method == 'POST' and tail == ['remove']:
            check_version(entry, handler.read_json())
            rows.remove(entry)
            for image in entry['media']:
                self.screenshots.pop((issue, entry['id'], image['id']))
            return 200, dict(entry, media=[], updatedAt=now, updatedBy=self.author, version=entry['version'] + 1)
        if method == 'POST' and tail == ['images']:
            if len(entry['media']) >= 12:
                raise Problem(409, 'Keep at most 12 screenshots per evidence entry.')
            return 201, self.add_image(entry, *handler.read_multipart(image=True, limit=10_000_000))
        if method == 'POST' and len(tail) == 3 and tail[0] == 'images' and tail[2] == 'remove':
            if self.screenshots.pop((issue, entry['id'], tail[1]), None) is None:
                raise Problem(404, 'Evidence screenshot not found.')
            entry['media'] = [image for image in entry['media'] if image['id'] != tail[1]]
            return 200, entry
        raise Problem(404, 'Route not found.')


def check_version(entry, payload):
    version = payload.get('version') if isinstance(payload, dict) else None
    if type(version) is not int or version < 1:
        raise Problem(400, 'Send the evidence version.')
    if version != entry['version']:
        raise Problem(409, 'The evidence version is stale.', {'currentVersion': entry['version']})


def checked_fields(payload, *, create=False):
    if not isinstance(payload, dict):
        raise Problem(400, 'Send evidence fields.')
    fields = {key: payload[key] for key in ('title', 'note', 'pullRequestUrl', 'commitSha') if key in payload}
    if not fields or (create and 'title' not in fields):
        raise Problem(400, 'Send a title or a field to change.')
    for field, value in fields.items():
        limit = {'title': 200, 'note': 10000, 'pullRequestUrl': 2048, 'commitSha': 64}[field]
        if value is None and field != 'title':
            continue
        if not isinstance(value, str) or len(value) > limit or '\0' in value:
            raise Problem(400, f'Invalid {field}.')
        if field == 'title':
            fields[field] = value.strip()
            if not fields[field] or re.search(r'[\x00-\x1f\x7f]', fields[field]):
                raise Problem(400, 'Enter a title on one line.')
        elif field == 'note':
            fields[field] = value if value.strip() else None
        elif field == 'pullRequestUrl' and not https_url(value):
            raise Problem(400, 'Enter an HTTPS pull request URL.')
        elif field == 'commitSha':
            if not re.fullmatch(r'[0-9a-fA-F]{7,64}', value):
                raise Problem(400, 'Enter a hexadecimal commit SHA.')
            fields[field] = value.lower()
    return fields


def https_url(value):
    try:
        url = urlsplit(value)
        return (value.startswith('https://') and url.hostname and not url.username
                and not url.password and not re.search(r'[\s\x00-\x1f\x7f]', value))
    except ValueError:
        return False
