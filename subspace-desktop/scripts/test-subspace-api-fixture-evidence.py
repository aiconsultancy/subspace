#!/usr/bin/env python3
"""Offline HTTP checks for the fixture's issue evidence and private screenshots."""

import importlib.util
from pathlib import Path
from urllib.parse import urlencode
import unittest
import zlib

SPEC = importlib.util.spec_from_file_location(
    'fixture_server_tests', Path(__file__).with_name('test-subspace-api-test-server.py'))
SERVER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(SERVER)
FIXTURE = SERVER.FIXTURE


def png_at_size(size):
    png = FIXTURE.fixture_png()
    data_size = size - len(png) - 12
    chunk = b'prVt' + bytes(data_size)
    return (png[:-12] + data_size.to_bytes(4, 'big') + chunk
            + zlib.crc32(chunk).to_bytes(4, 'big') + png[-12:])


class EvidenceTests(SERVER.FixtureCase):
    def test_issue_evidence_is_separate_from_images_and_attachments_in_both_directions(self):
        issue = '/issues/SUB-2'
        entries = self.get(issue + '/evidence')['items']
        with_media, other = entries
        screenshot = with_media['media'][0]
        evidence_path = screenshot['url'].removeprefix('/api/v1')
        media_id = screenshot['id']
        status, data, headers = self.media_request(evidence_path)
        self.assertEqual((status, headers['Content-Type'], len(data)),
                         (200, 'image/png', screenshot['sizeBytes']))
        self.assertEqual(headers['X-Content-Type-Options'], 'nosniff')
        self.assertEqual(self.media_request(evidence_path.replace(with_media['id'], other['id']))[0], 404)
        self.assertEqual(self.media_request(evidence_path.replace(with_media['issueId'], 'SUB-3'))[0], 404)
        for path, method in [
            (f'/issues/media/{media_id}', 'GET'),
            (f'/issues/media/{media_id}/delete', 'POST'),
            (f'/issues/attachments/{media_id}', 'GET'),
            (f'/issues/attachments/{media_id}', 'DELETE'),
            (f'/issues/attachments/{media_id}/remove', 'POST'),
            (f'{issue}/attachments/{media_id}/restore', 'POST'),
        ]:
            self.assertEqual(self.media_request(path, method=method)[0], 404, path)
        for suffix, key in [('/images', 'id'), ('/attachments', 'mediaId'),
                            ('/attachments/removed', 'mediaId')]:
            self.assertNotIn(media_id, [item[key] for item in self.get(issue + suffix)['items']])
        status, attachment = self.upload(issue + '/attachments', 'diagram.png', 'image/png', data)
        self.assertEqual(status, 201)
        self.assertEqual(self.get(issue + '/evidence')['items'], entries)
        self.assertEqual(self.media_request(evidence_path.replace(media_id, attachment['mediaId']))[0], 404)

    def test_issue_evidence_paging_and_absent_routes(self):
        path = '/issues/SUB-2/evidence'
        first = self.get(path + '?limit=1')
        second = self.get(path + '?' + urlencode({'cursor': first['nextCursor']}))
        self.assertNotEqual(first['items'][0]['id'], second['items'][0]['id'])
        self.assertIsNone(second['nextCursor'])
        self.assertEqual(len(self.get('/issues/SUB-3/evidence')['items']), 1)
        self.assertEqual(self.get('/issues/SUB-1/evidence')['items'], [])
        self.server.fixture.issue_evidence.available = False
        self.assertEqual(self.media_request(path)[:2], (404, b""))
        self.assertEqual(self.media_request(first['items'][0]['media'][0]['url'].removeprefix('/api/v1'))[0], 404)

    def test_issue_evidence_writes_keep_screenshots_private_and_check_versions(self):
        issue = '/issues/SUB-1'
        path = issue + '/evidence'
        status, entry, _ = self.request(path, {'title': 'Keyboard playback'})
        self.assertEqual((status, entry['version'], entry['media']), (201, 1, []))
        entry_path = f'{path}/{entry["id"]}'

        status, image = self.upload(entry_path + '/images', 'playback.png', 'image/png', FIXTURE.fixture_png())
        self.assertEqual(status, 201)
        image_path = entry_path + '/images/' + image['id']
        self.assertEqual(self.media_request(image_path)[0], 200)
        for suffix, key in [('/images', 'id'), ('/attachments', 'mediaId')]:
            self.assertNotIn(image['id'], [row[key] for row in self.get(issue + suffix)['items']])
        status, attachment = self.upload(issue + '/attachments', 'fixture.txt', 'text/plain', b'Fixture\n')
        self.assertEqual(status, 201)
        self.assertEqual(self.get(path)['items'][0]['media'], [image])
        self.assertEqual(self.media_request(entry_path + '/images/' + attachment['mediaId'])[0], 404)

        status, changed, _ = self.request(entry_path, {'version': 1, 'note': 'Tab reaches Save.'}, method='PATCH')
        self.assertEqual((status, changed['version'], changed['note']), (200, 2, 'Tab reaches Save.'))
        status, conflict, _ = self.request(entry_path + '/remove', {'version': 1})
        self.assertEqual((status, conflict['currentVersion']), (409, 2))
        status, changed, _ = self.request(image_path + '/remove', method='POST')
        self.assertEqual((status, changed['media']), (200, []))
        self.assertEqual(self.media_request(image_path)[0], 404)
        self.assertEqual(self.request(entry_path + '/remove', {'version': 2})[0], 200)
        self.assertEqual(self.get(path)['items'], [])

    def test_project_evidence_groups_keep_totals_and_filter_the_preview_rows(self):
        path = '/projects/SUB/evidence'
        with self.server.lock:
            issue = self.server.fixture.find_issue('SUB-4')
            issue['state'] = next(state for state in FIXTURE.states('SUB') if state['type'] == 'completed')
        tracker = self.get(path)
        self.assertEqual(tracker['summary'], dict(
            issuesWithEvidence=2, entries=3, completedWithoutEvidence=1))
        group, = tracker['groups']
        self.assertEqual((group['tracker']['identifier'], group['issuesWithEvidence'], group['issuesTotal']),
                         ('SUB-1', 2, 2))

        done = self.get(path + '?groupBy=milestone&state=completed')
        group, = done['groups']
        self.assertEqual((group['milestone']['name'], group['issuesWithEvidence'], group['issuesTotal']),
                         ('First delivery', 1, 2))
        self.assertEqual([row['identifier'] for row in done['items']], ['SUB-3'])

        opened = self.get(path + '?groupBy=none&state=open')
        self.assertEqual(opened['summary']['completedWithoutEvidence'], 0)
        self.assertEqual(opened['groups'], [dict(key='all', tracker=None, milestone=None,
                                                 issuesWithEvidence=1, issuesTotal=4)])
        self.assertEqual([row['identifier'] for row in opened['items']], ['SUB-2'])
        self.assertEqual(self.get('/projects/OPS/evidence?groupBy=none')['groups'][0]['issuesWithEvidence'], 0)

    def test_project_evidence_cursor_filters_and_absent_route(self):
        path = '/projects/SUB/evidence'
        first = self.get(path + '?limit=1')
        cursor = urlencode({'cursor': first['nextCursor']})
        second = self.get(path + '?' + cursor)
        self.assertNotEqual(first['items'][0]['id'], second['items'][0]['id'])
        self.assertEqual(second['groups'], first['groups'])
        self.assertEqual(second['summary'], first['summary'])
        self.assertEqual(self.request(path + '?groupBy=none&' + cursor)[0], 400)
        self.assertIsNone(second['nextCursor'])

        person = self.get(path + '?addedBy=people&q=cold%20cache')
        row, = person['items']
        self.assertEqual((row['evidenceCount'], len(row['evidence'])), (1, 2))
        self.assertEqual(self.get(path + '?addedBy=agents&q=cold%20cache')['items'], [])
        self.server.fixture.issue_evidence.available = False
        self.assertEqual(self.media_request(path)[:2], (404, b""))

    def test_project_preview_breaks_timestamp_ties_by_descending_entry_id(self):
        with self.server.lock:
            fixture = self.server.fixture
            issue = fixture.find_issue('SUB-2')
            entries = fixture.issue_evidence.entries[issue['id']]
            for entry in entries:
                entry['createdAt'] = '2026-11-28T12:00:00Z'
            expected = sorted((entry['id'] for entry in entries), reverse=True)

        report = self.get('/projects/SUB/evidence')
        row = next(item for item in report['items'] if item['identifier'] == 'SUB-2')
        self.assertEqual([entry['id'] for entry in row['evidence']], expected)

    def test_project_evidence_cursor_stales_when_order_changes_with_the_same_totals(self):
        path = '/projects/SUB/evidence?groupBy=none'
        first = self.get(path + '&limit=1')
        cursor = urlencode({'cursor': first['nextCursor']})
        second = self.get(path + '&' + cursor)
        with self.server.lock:
            fixture = self.server.fixture
            for entry in fixture.issue_evidence.entries[second['items'][0]['id']]:
                entry['createdAt'] = '2099-01-01T00:00:00Z'

        status, problem, headers = self.request(path + '&' + cursor)
        self.assertEqual((status, problem['type'], headers['Content-Type']),
                         (409, 'urn:subspace:problem:stale-cursor', 'application/problem+json'))
        rebuilt = self.get(path + '&limit=1')
        self.assertEqual(rebuilt['summary'], first['summary'])
        self.assertEqual(rebuilt['groups'], first['groups'])
        self.assertEqual(rebuilt['items'][0]['id'], second['items'][0]['id'])
        continuation = self.get(path + '&' + urlencode({'cursor': rebuilt['nextCursor']}))
        self.assertEqual(continuation['items'][0]['id'], first['items'][0]['id'])

    def test_project_evidence_previews_never_mix_screenshots_and_attachments(self):
        issue = '/issues/SUB-2'
        path = '/projects/SUB/evidence'
        project = self.get(path)
        row = next(item for item in project['items'] if item['identifier'] == 'SUB-2')
        entry = next(entry for entry in row['evidence'] if entry['media'])
        image = entry['media'][0]
        image_path = image['url'].removeprefix('/api/v1')
        status, data, _ = self.media_request(image_path)
        self.assertEqual(status, 200)
        for suffix, key in [('/images', 'id'), ('/attachments', 'mediaId'),
                            ('/attachments/removed', 'mediaId')]:
            self.assertNotIn(image['id'], [item[key] for item in self.get(issue + suffix)['items']])
        self.assertEqual(self.media_request('/issues/attachments/' + image['id'])[0], 404)
        status, attachment = self.upload(issue + '/attachments', 'diagram.png', 'image/png', data)
        self.assertEqual(status, 201)
        self.assertEqual(self.get(path), project)
        self.assertEqual(self.media_request(image_path.replace(image['id'], attachment['mediaId']))[0], 404)

    def test_issue_evidence_screenshot_size_boundary(self):
        path = '/issues/SUB-1/evidence'
        status, entry, _ = self.request(path, {'title': 'Playback', 'pullRequestUrl': 'HTTPS://example.com/pull/1'})
        self.assertEqual(status, 201)
        route = f'{path}/{entry["id"]}/images'
        limit = 10 * 1024 * 1024
        image = png_at_size(limit)
        status, accepted = self.upload(route, 'limit.png', 'image/png', image)
        self.assertEqual((status, accepted['sizeBytes']), (201, limit))
        self.assertEqual(self.upload(route, 'over.png', 'image/png', png_at_size(limit + 1))[0], 400)


if __name__ == '__main__':
    unittest.main()
