"""Issue evidence and its private screenshots for the loopback fixture."""

from __future__ import annotations


import hashlib
import re
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from threading import Lock
from time import monotonic
from urllib.parse import urlsplit

from subspace_api_fixture_attachments import MediaBytes, fixture_png
from subspace_api_fixture_http import Problem, page


REMOVED = 'The evidence this request added has since been removed.'
RESERVATION_SECONDS = 60


def evidence_problem(status, kind, detail):
    return Problem(status, detail, {'type': f'urn:subspace:problem:{kind}'})


def evidence_route(method, path):
    match = re.fullmatch(r'/api/v1/issues/([^/]+)(/evidence(?:/.*)?)', path)
    if not match:
        return None
    routes = {
        'GET': r'/evidence(?:/[^/]+(?:/images/[^/]+)?)?',
        'PATCH': r'/evidence/[^/]+',
        'POST': r'/evidence(?:/[^/]+/(?:remove|images(?:/[^/]+/remove)?))?',
    }
    return match, bool(re.fullmatch(routes.get(method, r'(?!)'), match[2]))


@dataclass
class Reservation:
    expires: float
    published: dict | None = None


class IssueEvidenceStore:
    def __init__(self, issues, author, now):
        self.available = True
        self.entries = {}
        self.screenshots = {}
        self.add_keys = {}
        self.upload_keys = {}
        self.write_lock = Lock()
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
            data = fixture_png()
            self.publish(entry, self.image(entry, name, 'image/png', data), data)

    def entry(self, issue, now, fields):
        return dict(id=str(uuid.uuid4()), issueId=issue, media=[], mediaRevision=0, title=fields['title'],
                    note=fields.get('note'), pullRequestUrl=fields.get('pullRequestUrl'),
                    commitSha=fields.get('commitSha'), createdBy=self.author, updatedBy=None,
                    relayedCrew=None, source='rest', createdAt=now, updatedAt=now, version=1, canEdit=True)

    def image(self, entry, name, mime, data):
        issue, evidence, media = entry['issueId'], entry['id'], str(uuid.uuid4())
        url = f'/api/v1/issues/{issue}/evidence/{evidence}/images/{media}'
        return dict(id=media, fileName=name, contentType=mime, sizeBytes=len(data),
                    sha256=hashlib.sha256(data).hexdigest(), url=url)

    def publish(self, entry, image, data):
        self.screenshots[entry['issueId'], entry['id'], image['id']] = MediaBytes(
            data, image['contentType'], image['fileName'], True)
        entry['media'].append(image)
        entry['mediaRevision'] += 1

    def upload_reply(self, entry, image):
        return dict(image, mediaRevision=entry['mediaRevision'], media=list(entry['media']))

    def route(self, method, reference, suffix, query, handler):
        server = handler.server
        parts = suffix.split('/')[2:]
        entry_id, *tail = parts or [None]
        if method == 'GET':
            with server.lock, self.write_lock:
                issue, writable = issue_scope(server.fixture, reference)
                return self.read(issue, suffix, entry_id, tail, query, writable)
        if method == 'POST' and tail == ['images']:
            name, mime, data, key = handler.read_multipart(image=True, with_request_key=True)
            return self.upload(server, reference, entry_id, (name, mime, data),
                               self.request_key(key) if key is not None else None)
        if method == 'POST' and not parts:
            payload = handler.read_json()
            fields = checked_fields(payload, create=True)
            key = self.request_key(payload['idempotencyKey']) if 'idempotencyKey' in payload else None
            with server.lock, self.write_lock:
                return self.add_entry(server.fixture, reference, fields, key)
        if (method == 'PATCH' and entry_id and not tail) or (method == 'POST' and tail == ['remove']):
            payload = handler.read_json()
            version = checked_version(payload)
            fields = checked_fields(payload) if method == 'PATCH' else None
            with server.lock, self.write_lock:
                issue = writable_issue(server.fixture, reference)
                return self.change_entry(issue, entry_id, version, fields)
        if method == 'POST' and len(tail) == 3 and tail[0] == 'images' and tail[2] == 'remove':
            with server.lock, self.write_lock:
                issue = writable_issue(server.fixture, reference)
                return self.remove_image(issue, entry_id, tail[1])
        return 404, None

    def remove_image(self, issue, entry_id, image_id):
        entry = self.find_entry(issue, entry_id)
        if self.screenshots.pop((issue, entry_id, image_id), None) is None:
            raise evidence_problem(404, 'evidence-image-not-found', 'Evidence screenshot not found.')
        entry['media'] = [image for image in entry['media'] if image['id'] != image_id]
        entry['mediaRevision'] += 1
        return 200, self.snapshot(entry)

    def snapshot(self, entry, **fields):
        return dict(entry, media=list(entry['media']), **fields)

    def snapshot_entries(self):
        with self.write_lock:
            return {issue: [self.snapshot(row) for row in rows] for issue, rows in self.entries.items()}

    def read(self, issue, suffix, entry_id, tail, query, writable):
        if not entry_id:
            return 200, page([self.snapshot(row, canEdit=writable) for row in self.entries.get(issue, [])],
                             query, issue + suffix, maximum=100)
        if not tail:
            return 200, self.snapshot(self.find_entry(issue, entry_id), canEdit=writable)
        if len(tail) == 2 and tail[0] == 'images':
            self.find_entry(issue, entry_id)
            screenshot = self.screenshots.get((issue, entry_id, tail[1]))
            if screenshot is None:
                raise evidence_problem(404, 'evidence-image-not-found', 'Evidence screenshot not found.')
            return 200, screenshot
        return 404, None

    def find_entry(self, issue, entry_id):
        entry = next((row for row in self.entries.get(issue, []) if row['id'] == entry_id), None)
        if entry is None:
            raise evidence_problem(404, 'evidence-not-found', 'Evidence not found.')
        return entry

    def add_entry(self, fixture, reference, fields, key):
        original = self.add_keys.get(key)
        issue, writable = issue_scope(fixture, original['issueId'] if original else reference, write=True)
        if original is not None:
            if original not in self.entries.get(issue, []):
                raise evidence_problem(410, 'evidence-removed', REMOVED)
            return 201, self.snapshot(original, canEdit=writable)
        require_unarchived(writable)
        now = datetime.now(timezone.utc).isoformat()
        entry = self.entry(issue, now, fields)
        self.entries.setdefault(issue, []).insert(0, entry)
        if key is not None:
            self.add_keys[key] = entry
        return 201, self.snapshot(entry)

    def change_entry(self, issue, entry_id, version, fields):
        entry = self.find_entry(issue, entry_id)
        if version != entry['version']:
            raise Problem(409, 'The evidence version is stale.', {'currentVersion': entry['version']})
        now = datetime.now(timezone.utc).isoformat()
        if fields is None:
            self.entries[issue].remove(entry)
            for image in entry['media']:
                self.screenshots.pop((issue, entry_id, image['id']))
            if entry['media']:
                entry['mediaRevision'] += 1
            entry['media'] = []
        if fields is None or any(entry[key] != value for key, value in fields.items()):
            entry.update(fields or {}, updatedAt=now, updatedBy=self.author, version=entry['version'] + 1)
        return 200, self.snapshot(entry)

    def upload(self, server, reference, entry_id, file, caller_key):
        with server.lock, self.write_lock:
            issue, writable = issue_scope(server.fixture, reference, write=True)
            # The fixture serves one organisation and authenticates a single caller.
            key = (issue, entry_id, caller_key) if caller_key is not None else None
            reservation = self.upload_keys.get(key)
            if reservation and reservation.published:
                image = reservation.published
                if (issue, entry_id, image['id']) not in self.screenshots:
                    raise evidence_problem(410, 'evidence-removed', 'This screenshot has since been removed.')
                return 201, self.upload_reply(self.find_entry(issue, entry_id), image)
            if reservation and reservation.expires > monotonic():
                raise evidence_problem(409, 'upload-in-progress', 'This screenshot upload is in progress.')
            if reservation:
                del self.upload_keys[key]
            entry = self.find_entry(issue, entry_id)
            require_unarchived(writable)
            self.check_capacity(entry)
            reservation = Reservation(monotonic() + RESERVATION_SECONDS) if key is not None else None
            if reservation is not None:
                self.upload_keys[key] = reservation

        try:
            image = self.image(entry, *file)
            with server.lock, self.write_lock:
                writable_issue(server.fixture, issue)
                if reservation and (self.upload_keys.get(key) is not reservation or reservation.expires <= monotonic()):
                    raise Problem(503, 'Screenshot reservation expired.')
                entry = self.find_entry(issue, entry_id)
                self.check_capacity(entry)
                self.publish(entry, image, file[2])
                if reservation:
                    reservation.published = image
                return 201, self.upload_reply(entry, image)
        finally:
            if reservation and reservation.published is None:
                with self.write_lock:
                    if self.upload_keys.get(key) is reservation:
                        del self.upload_keys[key]

    def check_capacity(self, entry):
        if len(entry['media']) >= 12:
            raise Problem(409, 'Keep at most 12 screenshots per evidence entry.')

    def request_key(self, key):
        if not isinstance(key, str) or not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}', key):
            raise Problem(400, 'Invalid idempotency key.')
        return self.author['userId'], key


def issue_scope(fixture, reference, *, write=False):
    row = fixture.find_issue(reference)
    if row is None:
        raise evidence_problem(404, 'issue-not-found', 'Issue not found.')
    project = next(project for project in fixture.projects if project['id'] == row['projectId'])
    can_edit = project.get('access', {}).get('canEditWork', True)
    if write and not can_edit:
        raise Problem(403, 'You cannot change evidence on this issue.')
    return row['id'], can_edit and not (row.get('archivedAt') or project.get('archivedAt'))


def require_unarchived(writable):
    if not writable:
        raise Problem(409, 'Unarchive the issue and project before changing evidence.')


def writable_issue(fixture, reference):
    issue, writable = issue_scope(fixture, reference, write=True)
    require_unarchived(writable)
    return issue


def checked_version(payload):
    version = payload.get('version') if isinstance(payload, dict) else None
    if type(version) is not int or version < 1:
        raise Problem(400, 'Send the evidence version.')
    return version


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
        return (value[:8].lower() == 'https://' and url.hostname and not url.username
                and not url.password and not re.search(r'[\s\x00-\x1f\x7f]', value))
    except ValueError:
        return False
