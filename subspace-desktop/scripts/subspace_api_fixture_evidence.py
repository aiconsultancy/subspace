"""Read-only issue evidence for the loopback fixture."""

import hashlib
import re
import uuid

from subspace_api_fixture_attachments import MediaBytes, fixture_png
from subspace_api_fixture_http import Problem, page


class IssueEvidenceStore:
    def __init__(self, issues, author, now):
        self.available = True
        self.entries = {}
        self.screenshots = {}
        png = fixture_png()
        self.add(issues['SUB-2'], author, now, 'Chart pans smoothly with a cold cache',
                 'Replayed the **Fallow Reach** route after the change.',
                 ['chart-pan.png', 'frame-timing.png'], png,
                 pull_request='https://example.com/fixture/charts/pull/42', commit='a1b2c3d4')
        self.add(issues['SUB-2'], author, now, 'Toolbar stays in place',
                 'The controls stayed visible while the chart refreshed.', [], png)
        self.add(issues['SUB-3'], author, now, 'The keyboard path reaches every control',
                 'Opened the issue and navigated its controls with the keyboard.', ['keyboard-path.png'], png)

    def add(self, issue, author, now, title, note, names, png, *, pull_request=None, commit=None):
        issue_id, entry_id = issue['id'], str(uuid.uuid4())
        media = []
        for name in names:
            media_id = str(uuid.uuid4())
            url = f'/api/v1/issues/{issue_id}/evidence/{entry_id}/images/{media_id}'
            media.append(dict(id=media_id, fileName=name, contentType='image/png', sizeBytes=len(png),
                              sha256=hashlib.sha256(png).hexdigest(), url=url))
            self.screenshots[issue_id, entry_id, media_id] = MediaBytes(png, 'image/png', name, True)
        entry = dict(id=entry_id, issueId=issue_id, title=title, note=note, media=media,
                     pullRequestUrl=pull_request, commitSha=commit, createdBy=author, updatedBy=None,
                     relayedCrew=None, source='rest', createdAt=now, updatedAt=now, version=1, canEdit=True)
        self.entries.setdefault(issue_id, []).append(entry)

    def route(self, method, issue, suffix, query):
        if suffix != '/evidence' and not suffix.startswith('/evidence/'):
            return None
        if self.available and method == 'GET':
            if suffix == '/evidence':
                return 200, page(self.entries.get(issue, []), query, issue + suffix, maximum=100)
            image = re.fullmatch(r'/evidence/([^/]+)/images/([^/]+)', suffix)
            if image and (screenshot := self.screenshots.get((issue, *image.groups()))):
                return 200, screenshot
        raise Problem(404, 'Route not found.')
