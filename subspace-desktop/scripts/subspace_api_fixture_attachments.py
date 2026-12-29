"""Issue attachments, image uploads and restore routes for the loopback fixture."""

import hashlib
import re
import struct
import uuid
import zlib
from email.parser import BytesParser
from email.policy import default as email_policy
from functools import cache

from subspace_api_fixture_http import Problem, instant, page


@cache
def fixture_png():
    def chunk(kind, data):
        return struct.pack('!I', len(data)) + kind + data + struct.pack('!I', zlib.crc32(kind + data))
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('!2I5B', 240, 120, 8, 2, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress(fixture_pixels(240, 120))) + chunk(b'IEND', b''))


def fixture_pixels(width, height):
    """A diagonal blue-to-amber gradient with a light band, so a preview shows real cropping."""
    rows = []
    for y in range(height):
        row = bytearray(b'\x00')
        for x in range(width):
            t = (x + y) / (width + height)
            band = 60 if abs(x - 2 * y) < 12 else 0
            row += bytes((min(255, int(40 + 200 * t) + band), min(255, int(90 + 80 * t) + band),
                          min(255, int(200 - 150 * t) + band)))
        rows.append(bytes(row))
    return b''.join(rows)


# A small Markdown attachment for the issue page's attachment viewer.
FIXTURE_PLAN = b"""# Fixture plan

Notes for the fixture review.

## Steps

- Read the issue and its attachments.
- Post a text comment.
- Close the viewer with Escape.

## Links

See the [fixture guide](https://example.invalid/fixture-guide).
"""


class MediaBytes:
    def __init__(self, data, mime, name, image):
        self.data, self.mime, self.name, self.image = data, mime, name, image


def descriptor(record):
    return dict(mediaId=record['id'], kind=record['kind'], fileName=record['fileName'],
                contentType=record['contentType'], sizeBytes=len(record['bytes']), url=record['url'],
                sha256=record['sha256'], version=1, publicFileId='', expiresAt=None)


def image_metadata(record):
    return {key: record[key] for key in ('id', 'issueId', 'fileName', 'contentType', 'sizeBytes',
                                        'url', 'sha256', 'createdAt', 'uploadedBy')}


class AttachmentStore:
    def add_media(self, row, name, mime, data, image):
        if row['archivedAt']:
            raise Problem(409, 'The issue is archived.')
        media_id = str(uuid.uuid4())
        kind, route = ('image', 'media') if image else ('file', 'attachments')
        record = dict(id=media_id, issueId=row['id'], fileName=name, contentType=mime,
                      sizeBytes=len(data), url=f'/api/v1/issues/{route}/{media_id}',
                      sha256=hashlib.sha256(data).hexdigest(), createdAt=instant(),
                      uploadedBy=self.attachment_uploader,
                      bytes=data, kind=kind, deleted=False, removed=False)
        self.media[media_id] = record
        return image_metadata(record) if image else descriptor(record)

    def attachment_removal(self, row, record):
        if row['archivedAt']:
            return 'archived'
        bodies = [self.detail(row)['description']]
        bodies.extend(c['body'] for c in self.comments
                      if c['issueId'] == row['id'] and not c['deletedAt'])
        references = (f'nett-media:{record["id"]}', record['url'])
        return 'linked' if any(ref in body for ref in references for body in bodies) else 'available'


class AttachmentHandler:
    def issue_media_route(self, method, row, suffix, query):
        fixture = self.server.fixture
        if method == 'GET' and suffix == '/attachments/removed':
            items = [descriptor(m) for m in fixture.media.values()
                     if m['issueId'] == row['id'] and m['kind'] == 'file' and m['removed']]
            return 200, page(items, query, row['id'] + suffix, maximum=100)
        restore = re.fullmatch(r'/attachments/([^/]+)/restore', suffix)
        if method == 'POST' and restore:
            record = fixture.media.get(restore[1])
            if not record or record['issueId'] != row['id'] or record['kind'] != 'file':
                raise Problem(404, 'Media not found.')
            if record['deleted'] and not record['removed']:
                raise Problem(404, 'Media not found.')
            if row['archivedAt'] and record['deleted']:
                raise Problem(409, 'The issue is archived.')
            changed = record['removed']
            record['deleted'] = False
            record['removed'] = False
            return 200, changed
        if suffix in ('/images', '/attachments'):
            image = suffix == '/images'
            if method == 'POST':
                name, mime, data = self.read_multipart(image)
                return 201, fixture.add_media(row, name, mime, data, image)
            if method == 'GET':
                rows = [m for m in fixture.media.values() if m['issueId'] == row['id'] and not m['deleted']
                        and m['kind'] == ('image' if image else 'file')]
                items = [image_metadata(m) if image else
                         dict(descriptor(m), removal=fixture.attachment_removal(row, m)) for m in rows]
                return 200, page(items, query, row['id'] + suffix, maximum=100)
        return None

    def media_route(self, method, match):
        fixture = self.server.fixture
        record = fixture.media.get(match[2])
        if record is None:
            raise Problem(404, 'Media not found.')
        recoverable = method == 'POST' and match[1] == 'attachments' and match[3] == '/remove'
        if recoverable or (method == 'POST' and match[1] == 'media' and match[3] == '/delete') or (method == 'DELETE' and match[1] == 'attachments'):
            row = fixture.find_issue(record['issueId'])
            if row['archivedAt']:
                raise Problem(409, 'The issue is archived.')
            if (recoverable or method == 'DELETE') and not record['deleted'] and fixture.attachment_removal(row, record) == 'linked':
                raise Problem(409, 'The file is referenced by an issue, comment or document.')
            changed = not record['deleted'] or (record['removed'] and not recoverable)
            if changed:
                record['removed'] = recoverable
            record['deleted'] = True
            return 200, changed
        if method != 'GET' or record['deleted'] or (match[1] == 'media' and record['kind'] != 'image'):
            raise Problem(404, 'Media not found.')
        return 200, MediaBytes(record['bytes'], record['contentType'], record['fileName'], match[1] == 'media')

    def read_multipart(self, image, *, limit=None, with_request_key=False):
        if limit is None:
            limit = 10 * 1024 * 1024 if image else 10_000_000
        try:
            size = int(self.headers.get('Content-Length', '0'))
        except ValueError as error:
            raise Problem(400, 'Invalid size.') from error
        if not 0 < size <= limit + 65536:
            raise Problem(413, 'Attachment too large.')
        mime = self.headers.get('Content-Type', '')
        message = BytesParser(policy=email_policy).parsebytes(f'Content-Type: {mime}\r\n\r\n'.encode() + self.rfile.read(size))
        parts = list(message.iter_parts())
        names = [part.get_param('name', header='Content-Disposition') for part in parts]
        keyed = with_request_key and sorted(names, key=str) == ['file', 'idempotencyKey']
        if names != ['file'] and not keyed:
            raise Problem(400, 'Send one file field.')
        part = parts[names.index('file')]
        data, name, mime = part.get_payload(decode=True), part.get_filename(), part.get_content_type()
        if not name or len(name) > 255 or any(c in name for c in '/\\\r\n\x00') or not data or len(data) > limit:
            raise Problem(400, 'Invalid file.')
        signatures = {'image/png': b'\x89PNG\r\n\x1a\n', 'image/jpeg': b'\xff\xd8\xff',
                      'image/gif': b'GIF8', 'image/webp': b'RIFF', 'application/pdf': b'%PDF-'}
        valid = data.startswith(signatures[mime]) if mime in signatures else False
        if not image and mime in ('text/plain', 'text/markdown'):
            try:
                valid = '\x00' not in data.decode('utf-8')
            except UnicodeError:
                valid = False
        if not image and mime in ('application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                                 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                                 'application/vnd.openxmlformats-officedocument.presentationml.presentation'):
            valid = data.startswith(b'PK\x03\x04')
        if not valid or (image and not mime.startswith('image/')):
            raise Problem(400, 'Unsupported file content.')
        if mime == 'image/png':
            if len(data) < 24:
                raise Problem(400, 'Invalid PNG header.')
            width, height = struct.unpack('!II', data[16:24])
            if width > 4096 or height > 4096 or width * height > 16_777_216:
                raise Problem(400, 'Image dimensions are too large.')
        if with_request_key:
            key = parts[names.index('idempotencyKey')].get_content() if keyed else None
            return name, mime, data, key
        return name, mime, data
