#!/usr/bin/env python3
"""Offline HTTP contract checks. Works with python3 -I and uses only the stdlib."""

import importlib.util
import json
import sys
import uuid
from datetime import date, datetime
from pathlib import Path
import threading
import time
import unittest
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

sys.path.insert(0, str(Path(__file__).resolve().parent))

SPEC = importlib.util.spec_from_file_location('fixture', Path(__file__).with_name('subspace_api_test_server.py'))
FIXTURE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(FIXTURE)

ISSUE_FIELDS = set('archivedAt assignee owner blocked commentCount createdAt cycle cycleId dueDate estimate id '
                   'identifier labels lastActivity lastActivityAt milestoneId parentId priority progress projectId '
                   'projectKey projectRank provenance pullRequestSummary readyForAgents relayedCrew state subIssueRank summary title todoCounts type updatedAt version'.split())
COMMENT_FIELDS = set('actualAuthor body createdAt deletedAt displayCreatedAt editedAt hasReplies id issueId media mentions '
                     'parentCommentId provenance relayedCrew replyCount resolved resolvedAt resolvedBy version'.split())
NOTIFICATION_TYPES = ('mentioned', 'issueCommentAdded', 'issueStateChanged', 'issueAssigned',
                      'decisionAnswerChanged', 'decisionCommentAdded')
DETAIL_FIELDS = set('archivedBy canceledAt children completedAt createdBy description duplicateOf mentions parent '
                    'relations startedAt subscription todos'.split())


class FixtureTests(unittest.TestCase):
    def setUp(self):
        self.server = FIXTURE.FixtureServer(0, 'fixture-access')
        self.worker = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.worker.start()
        self.addCleanup(self.close_server)

    def close_server(self):
        self.server.shutdown()
        self.server.server_close()
        self.worker.join()

    def request(self, path, body=None, jwt='fixture-access', method=None):
        headers = {'User-Agent': 'Subspace/fixture', 'Content-Type': 'application/json'}
        if jwt is not None:
            headers['Authorization'] = f'Bearer {jwt}'
        data = json.dumps(body).encode() if body is not None else None
        request = Request(self.server.origin + '/api/v1' + path, data=data, headers=headers, method=method)
        try:
            response = urlopen(request, timeout=3)
        except HTTPError as error:
            response = error
        with response:
            return response.status, json.load(response), response.headers

    def get(self, path):
        status, value, headers = self.request(path)
        self.assertEqual(status, 200, value)
        self.assertEqual(headers['Content-Type'], 'application/json')
        self.assertEqual(headers['X-Correlation-Id'], 'fixture')
        return value

    def updates(self, *projects):
        query = urlencode([('project', key) for key in projects])
        headers = {'Authorization': 'Bearer fixture-access', 'Accept': 'text/event-stream'}
        response = urlopen(Request(self.server.origin + '/api/v1/updates?' + query, headers=headers), timeout=3)
        self.addCleanup(response.close)
        self.assertEqual(response.status, 200)
        self.assertEqual(response.headers['Content-Type'], 'text/event-stream')
        self.assertEqual(response.headers['X-Content-Type-Options'], 'nosniff')
        self.assertEqual(self.next_event(response), ('ready', None))
        return response

    def next_event(self, response):
        name = response.readline().decode().removeprefix('event: ').strip()
        data = response.readline().decode().removeprefix('data: ')
        self.assertEqual(response.readline(), b'\n')
        return name, json.loads(data)

    def test_updates_stream_scopes_hints_and_sends_them_after_a_write(self):
        source = self.updates('SUB')
        target = self.updates('ops')
        issue = self.get('/issues/SUB-2')
        status, saved, _ = self.request('/issues/SUB-2', dict(version=issue['version'], title='Changed elsewhere'),
                                        method='PATCH')
        self.assertEqual(status, 200)
        kind, event = self.next_event(source)
        self.assertEqual(kind, 'issueChanged')
        self.assertEqual((event['identifier'], event['version'], event['projectKey']), ('SUB-2', saved['version'], 'SUB'))
        self.assertEqual(set(event), set('projectKey issueId identifier parentIdentifier version auditId action '
                                         'actorType occurredAt'.split()))
        self.assertEqual(event['action'], 'issue.changed')
        self.assertNotEqual(uuid.UUID(event['auditId']).int, 0)
        self.assertEqual(self.request('/issues/SUB-2/comments', {'body': 'Elsewhere'})[0], 201)
        _, event = self.next_event(source)
        self.assertEqual((event['action'], event['version']), ('comment.created', saved['version']))
        self.assertEqual(self.upload('/issues/SUB-2/attachments', 'notes.txt', 'text/plain', b'notes')[0], 201)
        _, event = self.next_event(source)
        self.assertEqual((event['action'], event['version']), ('attachment.added', saved['version']))
        self.assertEqual(self.get('/issues/SUB-2')['version'], saved['version'])
        root = self.get('/issues/SUB-1')
        project = self.get('/projects/OPS')
        move = dict(version=root['version'], destinationProjectId=project['id'])
        preview = self.request('/issues/SUB-1/move-preview', move)[1]
        self.assertEqual(self.request('/issues/SUB-1/move', dict(move, token=preview['token']))[0], 200)
        moved = [self.next_event(source)[1] for _ in preview['issues']]
        self.assertEqual([(e['identifier'], e['projectKey'], e['action']) for e in moved],
                         [(i['newIdentifier'], 'OPS', 'issue.changed') for i in preview['issues']])
        self.assertEqual([self.next_event(target)[1] for _ in moved], moved)

    def test_a_later_change_elsewhere_bumps_the_version_and_hints(self):
        response = self.updates('SUB', 'OPS')
        self.server.change_after = 0.1
        before = self.get('/issues/SUB-1')
        _, event = self.next_event(response)
        after = self.get('/issues/SUB-1')
        self.assertEqual((event['version'], event['action']), (before['version'] + 1, 'issue.changed'))
        self.assertEqual(after['title'], before['title'] + ' (changed elsewhere)')

    def test_updates_stream_can_be_absent_and_checks_authentication_and_projects(self):
        self.assertEqual(self.request('/updates?project=SUB', jwt=None)[0], 401)
        self.assertEqual(self.request('/updates')[0], 400)
        self.assertEqual(self.request('/updates?project=SUB%23')[0], 400)
        self.assertEqual(self.request('/updates?project=SUB&project=ZZZ')[0], 404)
        self.server.updates.enabled = False
        self.assertEqual(self.request('/updates?project=SUB')[0], 404)

    def test_move_preview_confirms_tracker_children_and_old_identifiers_still_resolve(self):
        root = self.get('/issues/SUB-1')
        target = self.get('/projects/OPS')
        status, preview, _ = self.request('/issues/SUB-1/move-preview', dict(version=root['version'], destinationProjectId=target['id']))
        self.assertEqual(status, 200)
        self.assertEqual([i['newIdentifier'] for i in preview['issues']], ['OPS-2', 'OPS-3', 'OPS-4'])
        status, result, _ = self.request('/issues/SUB-1/move', dict(version=root['version'], destinationProjectId=target['id'], token=preview['token']))
        self.assertEqual(status, 200)
        self.assertEqual(result['issue']['identifier'], 'OPS-2')
        self.assertEqual(self.get('/issues/SUB-2')['identifier'], 'OPS-3')
        self.assertEqual(len(result['moved']), 3)

    def test_chat_upload_round_trip_and_short_reference_resolution(self):
        import base64
        data = '\n'.join(f'Fixture line {n}' for n in range(1, 26)).encode()
        status, upload, _ = self.request('/chat/uploads', dict(uploadId=str(uuid.uuid4()), fileName='brief.md',
            contentType='text/markdown', base64=base64.b64encode(data).decode()))
        self.assertEqual(status, 201)
        self.assertEqual(len(upload['reference']), 26)
        self.assertEqual(upload['sizeBytes'], len(data))
        status, cards, _ = self.request('/resolve', dict(references=[upload['reference']]))
        self.assertEqual(status, 200)
        self.assertEqual(cards['items'][0]['upload'], upload)
        req = Request(self.server.origin + upload['url'], headers={'Authorization': 'Bearer fixture-access'})
        with urlopen(req) as response:
            self.assertEqual(response.read(), data)

    def test_chat_upload_failure_injection_is_opt_in_and_by_name(self):
        import base64
        body = lambda name: dict(uploadId=str(uuid.uuid4()), fileName=name, contentType='text/plain',
                                 base64=base64.b64encode(b'fixture').decode())
        status, _, _ = self.request('/chat/uploads', body('fail-one.txt'))
        self.assertEqual(status, 201, 'off by default')
        self.server.fail_chat_uploads = FIXTURE.failure_rule('fail-')
        status, problem, _ = self.request('/chat/uploads', body('fail-two.txt'))
        self.assertEqual(status, 413)
        self.assertNotIn('two', json.dumps(problem))
        status, _, _ = self.request('/chat/uploads', body('kept.txt'))
        self.assertEqual(status, 201)
        self.server.fail_chat_uploads = FIXTURE.failure_rule('fail-:503')
        status, _, _ = self.request('/chat/uploads', body('fail-three.txt'))
        self.assertEqual(status, 503)
        with self.assertRaises(Exception):
            FIXTURE.failure_rule('fail-:200')

    def test_planning_choices_assign_clear_and_reject_cross_project_links(self):
        milestone = self.get('/projects/SUB/milestones?includeContent=false')['items'][0]
        self.assertIsNone(milestone['description'])
        cycle = self.get('/issue-cycles?project=SUB')['items'][0]
        issue = self.get('/issues/SUB-2')
        status, changed, _ = self.request('/issues/SUB-2',
            dict(version=issue['version'], milestoneId=milestone['id'], cycleId=cycle['id']), method='PATCH')
        self.assertEqual(status, 200)
        self.assertEqual(changed['milestoneId'], milestone['id'])
        self.assertEqual(changed['cycle']['id'], cycle['id'])
        status, cleared, _ = self.request('/issues/SUB-2',
            dict(version=changed['version'], milestoneId=None, cycleId=None), method='PATCH')
        self.assertEqual(status, 200)
        self.assertIsNone(cleared['milestoneId'])
        self.assertIsNone(cleared['cycle'])
        self.assertEqual(self.request('/issues/OPS-1',
            dict(version=1, milestoneId=milestone['id']), method='PATCH')[0], 400)
        self.assertEqual(self.request('/issues/SUB-1',
            dict(version=1, cycleId=cycle['id']), method='PATCH')[0], 400)

    def test_pull_requests_summary_cursor_pages_and_active_links(self):
        summary = self.get('/issues/SUB-1')['pullRequestSummary']
        self.assertEqual(summary, dict(total=24, open=8, closed=8, merged=8, closingPending=8,
                                       lastObservedAt=summary['lastObservedAt']))
        self.assertIsNone(self.get('/issues/SUB-2')['pullRequestSummary'])
        first = self.get('/issues/SUB-1/pull-requests')
        self.assertEqual(len(first['items']), 20)
        second = self.get('/issues/SUB-1/pull-requests?' + urlencode({'cursor': first['nextCursor']}))
        self.assertEqual(len(second['items']), 4)
        self.assertIsNone(second['nextCursor'])
        self.assertEqual(len({pr['id'] for pr in first['items'] + second['items']}), 24)
        all_rows = self.get('/issues/SUB-1/pull-requests?includeInactive=true&limit=100')['items']
        self.assertEqual(len(all_rows), 25)
        expected = set('id repository number url title authorLogin state isDraft headBranch baseBranch referenceKind '
                       'referenceSources referenceActive completion mergedAt closedAt githubUpdatedAt lastObservedAt'.split())
        self.assertEqual(set(all_rows[0]), expected)
        self.assertEqual(set(all_rows[0]['repository']), {'owner', 'name', 'fullName', 'url'})
        self.assertEqual(sum(not pr['referenceActive'] for pr in all_rows), 1)

    def test_pull_requests_route_limits_scopes_and_undeployed_server(self):
        for limit in (0, 101):
            self.assertEqual(self.request(f'/issues/SUB-1/pull-requests?limit={limit}')[0], 400)
        first = self.get('/issues/SUB-1/pull-requests?limit=1')
        cursor = urlencode({'cursor': first['nextCursor']})
        self.assertEqual(self.request('/issues/SUB-2/pull-requests?' + cursor)[0], 400)
        self.assertEqual(self.request('/issues/SUB-1/pull-requests?includeInactive=true&' + cursor)[0], 400)
        self.assertEqual(self.get('/issues/SUB-2/pull-requests')['items'], [])
        self.server.fixture.pull_requests_available = False
        self.assertEqual(self.request('/issues/SUB-1/pull-requests')[0], 404)
        self.assertEqual(self.request('/issues/SUB-1')[0], 200)

    def media_request(self, path, data=None, method=None, mime='application/json'):
        request = Request(self.server.origin + '/api/v1' + path, data=data, method=method,
                          headers={'User-Agent': 'Subspace/fixture', 'Authorization': 'Bearer fixture-access', 'Content-Type': mime})
        try:
            response = urlopen(request, timeout=3)
        except HTTPError as error:
            response = error
        with response:
            return response.status, response.read(), response.headers

    def upload(self, route, name, mime, data):
        boundary = 'fixture-boundary'
        body = (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{name}"\r\nContent-Type: {mime}\r\n\r\n'.encode()
                + data + f'\r\n--{boundary}--\r\n'.encode())
        status, body, _ = self.media_request(route, body, 'POST', f'multipart/form-data; boundary={boundary}')
        return status, json.loads(body)

    def test_media_metadata_paging_inline_descriptors_and_private_image_bytes(self):
        images = self.get('/issues/SUB-1/images?limit=1')
        self.assertEqual(len(images['items']), 1)
        self.assertTrue(images['nextCursor'])
        next_page = self.get('/issues/SUB-1/images?' + urlencode({'limit': 1, 'cursor': images['nextCursor']}))
        self.assertNotEqual(images['items'][0]['id'], next_page['items'][0]['id'])
        attachments = self.get('/issues/SUB-1/attachments')['items']
        self.assertEqual(len(attachments), 3)
        self.assertTrue(all(m['kind'] == 'file' for m in attachments))
        plan = next(m for m in attachments if m['fileName'] == 'Fixture plan.md')
        notes = next(m for m in attachments if m['fileName'] == 'Fixture notes.txt')
        self.assertEqual((plan['removal'], notes['removal']), ('available', 'linked'))
        status, data, headers = self.media_request('/issues/attachments/' + plan['mediaId'])
        self.assertEqual((status, data, headers['Content-Type']), (200, FIXTURE.FIXTURE_PLAN, 'text/markdown'))
        self.assertEqual(len(data), plan['sizeBytes'])
        self.assertEqual(headers['X-Content-Type-Options'], 'nosniff')
        self.assertEqual(headers['Content-Disposition'], 'attachment')
        self.assertTrue(all(set('mediaId kind fileName contentType sizeBytes url sha256'.split()) <= set(m) for m in attachments))
        self.assertNotIn('media', self.get('/issues/SUB-1'))
        comment = self.get('/issues/SUB-1/comments')['items'][0]
        self.assertEqual(len(comment['media']), 2)
        image = images['items'][0]
        status, data, headers = self.media_request('/issues/media/' + image['id'])
        self.assertEqual(status, 200)
        self.assertEqual(data, FIXTURE.fixture_png())
        self.assertEqual(headers['Content-Type'], 'image/png')
        self.assertEqual(headers['X-Content-Type-Options'], 'nosniff')

    def test_media_multipart_comments_and_distinct_cleanup_routes(self):
        status, image = self.upload('/issues/SUB-1/images', 'Fixture.png', 'image/png', FIXTURE.fixture_png())
        self.assertEqual(status, 201)
        status, file = self.upload('/issues/SUB-1/attachments', 'Fixture.md', 'text/markdown', b'# Fixture notes\n')
        self.assertEqual(status, 201)
        body = f'![Sketch](nett-media:{image["id"]})\n\n[Notes](nett-media:{file["mediaId"]})'
        status, posted, _ = self.request('/issues/SUB-1/comments', {'body': body})
        self.assertEqual(status, 201)
        self.assertEqual({m['mediaId'] for m in posted['media']}, {image['id'], file['mediaId']})
        status, removed, _ = self.media_request('/issues/media/' + image['id'] + '/delete', b'{}', 'POST')
        self.assertEqual((status, json.loads(removed)), (200, True))
        self.assertEqual(self.media_request('/issues/media/' + image['id'])[0], 404)
        status, removed, _ = self.media_request('/issues/attachments/' + file['mediaId'], b'{}', 'DELETE')
        self.assertEqual((status, json.loads(removed)['detail']),
                         (409, 'The file is referenced by an issue, comment or document.'))
        self.assertEqual(self.media_request(file['url'].removeprefix('/api/v1'))[0], 200)
        next(c for c in self.server.fixture.comments if c['id'] == posted['id'])['deletedAt'] = FIXTURE.instant()
        status, removed, _ = self.media_request('/issues/attachments/' + file['mediaId'] + '/remove', b'{}', 'POST')
        self.assertEqual((status, json.loads(removed)), (200, True))
        status, removed, _ = self.media_request('/issues/attachments/' + file['mediaId'] + '/remove', b'{}', 'POST')
        self.assertEqual((status, json.loads(removed)), (200, False))
        removed = self.get('/issues/SUB-1/attachments/removed')['items']
        self.assertEqual([m['mediaId'] for m in removed], [file['mediaId']])
        status, restored, _ = self.request(f'/issues/SUB-1/attachments/{file["mediaId"]}/restore', {})
        self.assertEqual((status, restored), (200, True))
        self.assertEqual(self.get('/issues/SUB-1/attachments/removed')['items'], [])

    def test_attachment_removal_matches_direct_links_and_archived_precedence(self):
        status, file = self.upload('/issues/SUB-1/attachments', 'Fixture.png', 'image/png', FIXTURE.fixture_png())
        self.assertEqual((status, file['kind']), (201, 'file'))
        row = self.server.fixture.find_issue('SUB-1')
        self.server.fixture.descriptions[row['id']] = f'[File]({file["url"]})'
        self.assertIn('linked', {m['removal'] for m in self.get('/issues/SUB-1/attachments')['items']
                                 if m['mediaId'] == file['mediaId']})
        row['archivedAt'] = FIXTURE.instant()
        self.assertTrue(all(m['removal'] == 'archived' for m in self.get('/issues/SUB-1/attachments')['items']))
        self.assertEqual(self.media_request(file['url'].removeprefix('/api/v1'), b'{}', 'DELETE')[0], 409)

    def test_media_preflight_rejections_and_archive_boundary(self):
        self.assertEqual(self.upload('/issues/SUB-1/images', 'Fixture.svg', 'image/svg+xml', b'<svg/>')[0], 400)
        self.assertEqual(self.upload('/issues/SUB-1/images', 'Fixture.png', 'image/png', b'wrong bytes')[0], 400)
        self.assertEqual(self.upload('/issues/SUB-5/images', 'Fixture.png', 'image/png', FIXTURE.fixture_png())[0], 409)
        status, _, _ = self.media_request('/issues/SUB-1/images', b'bad', 'POST', 'application/json')
        self.assertEqual(status, 400)

    def test_loopback_and_required_authentication_for_every_route(self):
        self.assertEqual(self.server.server_address[0], '127.0.0.1')
        routes = ['/me', '/projects', '/projects/SUB/workflow-states', '/issues',
                  '/issues/groups?groupBy=stateType', '/issues/SUB-1', '/issues/SUB-1/relations',
                  '/issues/SUB-1/activity', '/issues/SUB-1/comments', '/issues/SUB-1/comments/fake/replies']
        for route in routes:
            for jwt in (None, 'wrong'):
                status, value, headers = self.request(route, jwt=jwt)
                self.assertEqual(status, 401)
                self.assertEqual(value['status'], 401)
                self.assertEqual(headers['Content-Type'], 'application/problem+json')
        self.assertEqual(self.request('/issues/SUB-1/comments', {'body': 'Refused'}, jwt=None)[0], 401)
        with self.assertRaises(ValueError):
            FIXTURE.FixtureServer(0, '')

    def test_identity_projects_and_workflows_match_wire_fields(self):
        me = self.get('/me')
        self.assertEqual(set(me), set('userId kind displayName username email agentName agentRank fleet ship'.split()))
        self.assertEqual(me['displayName'], 'Ada Fixture')
        self.assertEqual(me['username'], 'ada')
        projects = self.get('/projects?includeArchived=true&limit=200')
        self.assertEqual(set(projects), {'items', 'nextCursor'})
        self.assertEqual([p['key'] for p in projects['items']], ['SUB', 'OPS'])
        for project in projects['items']:
            states = self.get('/projects/' + project['key'] + '/workflow-states?limit=200')['items']
            self.assertEqual([s['type'] for s in states], list(FIXTURE.STATE_TYPES))
            self.assertEqual(set(states[0]), {'id', 'projectId', 'name', 'type', 'position', 'isDefault'})
            self.assertTrue(all(s['projectId'] == project['id'] for s in states))
            self.assertEqual([s['id'] for s in states if s['isDefault']], [project['defaultStateId']])

    def issue_phone_invite(self, body):
        return self.request('/me/pairing/invites', dict(expiresInSeconds=300, **body), method='POST')

    def test_phone_pairing_fixture_issues_a_managed_invite_and_reports_the_phone(self):
        self.server.headscale_settings = True
        self.server.phone_pairing = 'paired'
        coordinator = self.get('/me/pairing')['headscaleCoordinator']
        status, invite, _ = self.issue_phone_invite(dict(headscaleCoordinator=coordinator))
        self.assertEqual(status, 201)
        self.assertEqual(invite['invite'], 'spair1.' + 'A' * 64)
        self.assertEqual(invite['network'], dict(coordinator=coordinator, key='fixture-headscale-key'))
        redeemed = self.get('/me/pairing/invites/' + invite['inviteId'])
        self.assertEqual(redeemed['redeemedDevice']['label'], 'Fixture phone')
        self.assertEqual(self.request('/me/pairing/invites/' + invite['inviteId'], method='DELETE')[0], 409)

    def test_phone_pairing_fixture_issues_a_sign_in_invite_and_cancels_it(self):
        self.server.headscale_settings = True
        self.server.phone_pairing = 'signin-only'
        self.assertNotIn('headscaleCoordinator', self.get('/me/pairing'))
        status, invite, _ = self.issue_phone_invite({})
        self.assertEqual(status, 201)
        self.assertNotIn('network', invite)
        self.assertIsNone(self.get('/me/pairing/invites/' + invite['inviteId'])['redeemedDevice'])
        self.assertEqual(self.request('/me/pairing/invites/' + invite['inviteId'], method='DELETE')[0], 200)
        self.assertEqual(self.server.phone_pairing_cancelled, [invite['inviteId']])

    def test_phone_pairing_fixture_can_fail_status_reads(self):
        self.server.headscale_settings = True
        self.server.phone_pairing = 'unconfirmed'
        status, invite, _ = self.issue_phone_invite({})
        self.assertEqual(status, 201)
        self.assertEqual(self.request('/me/pairing/invites/' + invite['inviteId'])[0], 503)

    def test_phone_pairing_routes_are_absent_unless_chosen(self):
        self.server.headscale_settings = True
        self.assertEqual(self.request('/me/pairing/invites/' + str(uuid.uuid4()))[0], 404)

    def test_tracker_children_relations_and_activity_wire_fields(self):
        rows = self.get('/issues')['items']
        self.assertTrue(all(set(r) == ISSUE_FIELDS for r in rows))
        self.assertTrue(all(r['lastActivityAt'] for r in rows))
        tracker = self.get('/issues/SUB-1')
        self.assertEqual(set(tracker), ISSUE_FIELDS | DETAIL_FIELDS)
        self.assertEqual(tracker['type'], 'tracker')
        self.assertEqual((tracker['progress']['done'], tracker['progress']['total']), (1, 2))
        self.assertEqual(len(tracker['children']['items']), 2)
        self.assertTrue(all(c['parentId'] == tracker['id'] for c in tracker['children']['items']))
        self.assertEqual(self.get('/issues/' + tracker['id'])['identifier'], 'SUB-1')
        self.assertEqual(self.get('/issues/SUB-2')['parent']['identifier'], 'SUB-1')
        relations = self.get('/issues/SUB-1/relations')['items']
        self.assertEqual(set(relations[0]), ISSUE_FIELDS | {'kind'})
        self.assertEqual(relations[0]['kind'], 'relatedTo')
        events = self.get('/issues/SUB-1/activity')
        self.assertEqual(set(events), {'items', 'nextCursor', 'references'})
        self.assertEqual(set(events['references']), {'people', 'projects', 'issues', 'labels', 'decisions'})
        self.assertEqual(set(events['items'][0]), set('actor changeId comment data dataVersion displayAt id issueId kind occurredAt'.split()))
        self.assertEqual(events['items'][0]['kind'], 'comment.created')

    def test_parent_candidates_exclude_self_descendants_and_archived_ancestry(self):
        fixture = self.server.fixture
        for ref in ('SUB-2', 'SUB-3', 'OPS-1'):
            fixture.find_issue(ref)['type'] = 'tracker'
        fixture.find_issue('SUB-3')['parentId'] = fixture.find_issue('SUB-2')['id']
        route = '/issues?type=tracker&includeArchived=true&parentFor='
        keys = lambda parent: {r['identifier'] for r in self.get(route + parent)['items']}
        self.assertEqual(keys('SUB-1'), {'OPS-1'})
        self.assertEqual(keys('new'), {'SUB-1', 'SUB-2', 'SUB-3', 'OPS-1'})
        fixture.descriptions[fixture.find_issue('OPS-1')['id']] = 'A description-only search match.'
        self.assertEqual(keys('SUB-1&q=description-only'), {'OPS-1'})
        fixture.find_issue('SUB-1')['parentId'] = fixture.find_issue('SUB-3')['id']
        self.assertEqual(keys('new'), {'OPS-1'})
        fixture.find_issue('SUB-1')['parentId'] = None
        fixture.find_issue('SUB-1')['archivedAt'] = '2026-10-01T12:00:00Z'
        self.assertEqual(keys('new'), {'OPS-1'})

    def test_filters_and_orders(self):
        sub = self.get('/issues?project=SUB&parent=none')['items']
        self.assertEqual({r['identifier'] for r in sub}, {'SUB-1', 'SUB-4'})
        children = self.get('/issues?parent=SUB-1&order=manual')['items']
        self.assertEqual([r['identifier'] for r in children], ['SUB-2', 'SUB-3'])
        self.assertEqual(self.get('/issues?type=tracker&stateType=started')['items'][0]['identifier'], 'SUB-1')
        trackers = self.get('/issues?q=fixture&limit=20&type=tracker')['items']
        self.assertEqual([(r['identifier'], r['projectKey'], r['parentId']) for r in trackers],
                         [('SUB-1', 'SUB', None)])
        self.assertEqual(self.get('/issues?assignee=none')['items'][0]['identifier'], 'OPS-1')
        self.assertTrue(all(r['assignee']['displayName'] == 'Ada Fixture' for r in self.get('/issues?assignee=me')['items']))
        self.assertEqual(len(self.get('/issues?stateType=backlog&stateType=unstarted')['items']), 2)
        self.assertEqual(len(self.get('/issues?includeArchived=true')['items']), 6)
        self.assertEqual(self.get('/issues?q=SUB-4')['items'][0]['title'], 'Review the discussion')
        self.assertEqual(self.get('/issues?priority=0')['items'][0]['identifier'], 'OPS-1')
        state_id = self.get('/issues/SUB-2')['state']['id']
        self.assertEqual(len(self.get('/issues?stateId=' + state_id)['items']), 2)
        recent = self.get('/issues?order=activity')['items']
        since = urlencode({'activitySince': recent[0]['lastActivityAt']})
        self.assertEqual(len(self.get('/issues?' + since)['items']), 1)
        self.assertEqual(self.get('/issues?activitySince=2099-01-01T00:00:00Z')['items'], [])
        self.assertEqual(self.get('/issues?due=thisWeek')['items'][0]['identifier'], 'SUB-2')
        self.assertEqual(len(self.get('/issues?due=none')['items']), 3)
        priorities = [r['priority'] or 5 for r in self.get('/issues?order=priority')['items']]
        self.assertEqual(priorities, sorted(priorities))

    def test_decision_list_filters_and_pages(self):
        tracker = self.get('/issues/SUB-1')
        rows = self.get('/decisions?issue=SUB-1')['items']
        self.assertEqual({row['status'] for row in rows}, {'accepted', 'proposed', 'superseded'})
        self.assertEqual(len(rows), 3)
        # The latest record was backdated. Its decided-on date does not
        # move it behind older records on a later page.
        created = [row['createdAt'] for row in rows]
        self.assertEqual(created, sorted(created, reverse=True))
        self.assertLess(rows[0]['decidedOn'], rows[1]['decidedOn'])
        self.assertEqual([row['status'] for row in rows], ['proposed', 'accepted', 'superseded'])
        self.assertEqual(self.get(f"/decisions?issue={tracker['id']}")['items'], rows)
        self.assertEqual(self.get('/decisions?issue=SUB-2'), {'items': [], 'nextCursor': None})
        self.assertEqual(self.get('/decisions?issue=SUB-4')['items'], [row for row in rows if row['status'] == 'accepted'])
        self.assertEqual(self.get('/decisions?project=OPS')['items'], [])
        self.assertEqual(self.get('/decisions?madeByType=agent&tag=review&q=handover')['items'],
                         [row for row in rows if row['status'] == 'proposed'])
        narrowed = self.get('/decisions?status=accepted&status=superseded')
        self.assertEqual({row['status'] for row in narrowed['items']}, {'accepted', 'superseded'})
        first = self.get('/decisions?issue=SUB-1&limit=1')
        cursor = urlencode({'cursor': first['nextCursor']})
        second = self.get('/decisions?issue=SUB-1&limit=2&' + cursor)
        self.assertEqual(first['items'], rows[:1])
        self.assertEqual(second['items'], rows[1:])
        self.assertEqual(first['items'] + second['items'], rows)
        self.assertIsNone(second['nextCursor'])
        self.assertEqual(self.request('/decisions?issue=SUB-4&' + cursor)[0], 400)
        for query in ('issue=invalid', 'limit=101', 'status=invalid', 'madeByType=invalid'):
            self.assertEqual(self.request('/decisions?' + query)[0], 400)

    def test_decision_detail_and_activity_resolve_the_same_records(self):
        rows = self.get('/decisions?issue=SUB-1')['items']
        current = next(row for row in rows if row['status'] == 'accepted')
        prior = self.get('/decisions/' + current['supersedesId'])
        detail = self.get('/decisions/' + current['id'])
        self.assertEqual({key: detail[key] for key in current}, current)
        self.assertNotIn('decision', current)
        self.assertEqual(detail['recordedBy']['userId'], detail['recordedByUserId'])
        self.assertEqual(detail['provenance']['madeByType'], detail['madeByType'])
        self.assertEqual(self.get('/decisions/' + current['identifier'].lower()), detail)
        self.assertEqual(self.get('/decisions?q=' + current['identifier'])['items'], [current])
        self.assertEqual(detail['supersedes'], FIXTURE.decision_summary(prior))
        self.assertEqual(prior['supersededBy'], FIXTURE.decision_summary(current))
        self.assertEqual({link['identifier'] for link in detail['issues']['items']}, {'SUB-1', 'SUB-4'})
        self.assertEqual(self.get('/issues/SUB-1/activity?limit=1')['references']['decisions'], [])
        activity = self.get('/issues/SUB-1/activity')
        ids = {event['data']['decisionId'] for event in activity['items'] if event['kind'] == 'decision.logged'}
        self.assertEqual(ids, {str(uuid.UUID(row['id'])) for row in rows})
        self.assertCountEqual(activity['references']['decisions'],
                              [{key: row[key] for key in ('id', 'title', 'status')} for row in rows])
        self.assertEqual(self.get('/issues/SUB-2/activity')['references']['decisions'], [])

    def test_the_accepted_decision_has_an_answer_change_and_comments(self):
        rows = self.get('/decisions?issue=SUB-1')['items']
        accepted = next(row for row in rows if row['status'] == 'accepted')
        detail = self.get('/decisions/' + accepted['id'])
        self.assertTrue(detail['canChangeAnswer'])
        change, = detail['answerChanges']
        self.assertEqual((change['from']['status'], change['to']['status']), ('rejected', 'accepted'))
        roots = self.get(f"/decisions/{accepted['id']}/comments")
        self.assertEqual([root['replyCount'] for root in roots['items']], [1, 0])
        self.assertIsNone(roots['nextCursor'])
        self.assertEqual([m['status'] for m in roots['items'][1]['mentions']], ['notMember'])
        replies = self.get(f"/decisions/{accepted['id']}/comments/{roots['items'][0]['id']}/replies")
        self.assertEqual(replies['items'][0]['parentCommentId'], roots['items'][0]['id'])
        self.assertEqual([m['status'] for m in replies['items'][0]['mentions']], ['canRead'])
        proposed = next(row for row in rows if row['status'] == 'proposed')
        self.assertEqual(self.get(f"/decisions/{proposed['id']}/comments")['items'], [])
        self.assertEqual(self.request(f"/decisions/{accepted['id']}/comments", body={'body': 'x'})[0], 405)

    def test_the_fleet_option_adds_a_neutral_project_and_its_issues(self):
        self.assertNotIn('FLT', [row['key'] for row in self.get('/projects')['items']])
        self.assertEqual(self.request('/issues/FLT-212')[0], 404)
        fleet = FIXTURE.FixtureServer(0, 'fixture-access', fleet=True)
        worker = threading.Thread(target=fleet.serve_forever, daemon=True)
        worker.start()
        try:
            request = Request(fleet.origin + '/api/v1/issues/FLT-212',
                              headers={'Authorization': 'Bearer fixture-access'})
            with urlopen(request, timeout=3) as response:
                issue = json.load(response)
            self.assertEqual((issue['identifier'], issue['state']['type']), ('FLT-212', 'started'))
            self.assertEqual(issue['assignee']['displayName'], 'Bo Sample')
            keys = [row['key'] for row in fleet.fixture.projects]
            for key in ('FLT', 'NAV', 'MAP', 'WARP', 'RELAY'):
                self.assertIn(key, keys)
            # The demo world's issues the Fleet API fixture's crew work on.
            request = Request(fleet.origin + '/api/v1/issues/NAV-7',
                              headers={'Authorization': 'Bearer fixture-access'})
            with urlopen(request, timeout=3) as response:
                issue = json.load(response)
            self.assertEqual((issue['title'], issue['state']['type']),
                             ('Cancel tile decodes that leave the viewport', 'started'))
        finally:
            fleet.shutdown()
            fleet.server_close()
            worker.join()

    def test_the_fleet_records_its_fixture_addresses(self):
        for url, port, expected_url, expected_irc in (
            (None, None, 'http://127.0.0.1:18484', ('irc.example.test', 6697, True)),
            ('http://127.0.0.1:41234', 41235, 'http://127.0.0.1:41234', ('127.0.0.1', 41235, False)),
        ):
            fleet = FIXTURE.FixtureServer(0, 'fixture-access', fleet=True, fleet_api_url=url, fleet_irc_port=port)
            worker = threading.Thread(target=fleet.serve_forever, daemon=True)
            worker.start()
            try:
                request = Request(fleet.origin + '/api/v1/me/initiatives',
                                  headers={'Authorization': 'Bearer fixture-access'})
                with urlopen(request, timeout=3) as response:
                    items = json.load(response)['items']
                aurora = next(item['fleet'] for item in items if item.get('fleetId') == 'aurora')
                self.assertEqual(aurora['fleetApiUrl'], expected_url)
                self.assertEqual((aurora['ircHost'], aurora['ircPort'], aurora['ircTls']), expected_irc)
            finally:
                fleet.shutdown()
                fleet.server_close()
                worker.join()
        # The shared record is never changed by a server's address.
        self.assertEqual(FIXTURE.FLEET_INITIATIVE['fleet']['fleetApiUrl'], 'http://127.0.0.1:18484')

    def test_a_person_in_no_initiative_lists_none(self):
        status, value, _ = self.request('/me/initiatives')
        self.assertEqual(status, 200, value)
        self.assertTrue(value['items'])
        lonely = FIXTURE.FixtureServer(0, 'fixture-access', memberships=False)
        worker = threading.Thread(target=lonely.serve_forever, daemon=True)
        worker.start()
        try:
            request = Request(lonely.origin + '/api/v1/me/initiatives',
                              headers={'Authorization': 'Bearer fixture-access'})
            with urlopen(request, timeout=3) as response:
                self.assertEqual(json.load(response)['items'], [])
        finally:
            lonely.shutdown()
            lonely.server_close()
            worker.join()

    def test_the_memberships_read_can_be_held_as_a_waking_api_would(self):
        slow = FIXTURE.FixtureServer(0, 'fixture-access', initiatives_delay=0.3)
        worker = threading.Thread(target=slow.serve_forever, daemon=True)
        worker.start()
        try:
            request = Request(slow.origin + '/api/v1/me/initiatives',
                              headers={'Authorization': 'Bearer fixture-access'})
            started = time.monotonic()
            with urlopen(request, timeout=3) as response:
                self.assertTrue(json.load(response)['items'])
            self.assertGreaterEqual(time.monotonic() - started, 0.3)
        finally:
            slow.shutdown()
            slow.server_close()
            worker.join()

    def test_irc_credentials_are_issued_only_when_asked_for(self):
        fleet = {'host': 'irc.example.test', 'port': 6697}
        status, value, _ = self.request('/me/irc-credential', body=fleet, method='POST')
        self.assertEqual(status, 404, value)
        issuing = FIXTURE.FixtureServer(0, 'fixture-access', fleet=True, irc_credential=True)
        worker = threading.Thread(target=issuing.serve_forever, daemon=True)
        worker.start()

        def post(body, jwt='fixture-access'):
            headers = {'Content-Type': 'application/json'}
            if jwt:
                headers['Authorization'] = f'Bearer {jwt}'
            request = Request(issuing.origin + '/api/v1/me/irc-credential', data=json.dumps(body).encode(),
                              method='POST', headers=headers)
            try:
                response = urlopen(request, timeout=3)
            except HTTPError as error:
                response = error
            with response:
                return response.status, json.load(response)

        try:
            status, credential = post(fleet)
            self.assertEqual(status, 200, credential)
            self.assertEqual(set(credential), {'account', 'password', 'expiresAt'})
            self.assertEqual(credential['account'], 'ada')
            self.assertTrue(credential['password'].startswith('sirc1.'))
            expires = datetime.fromisoformat(credential['expiresAt'].replace('Z', '+00:00'))
            self.assertGreater(expires, datetime.now(expires.tzinfo))
            self.assertEqual(post({'host': 'IRC.example.test', 'port': 6697})[0], 200, 'host ignores case')
            self.assertEqual(post({'host': 'irc.example.org', 'port': 6697})[0], 404, 'not a fleet server')
            self.assertEqual(post({'host': 'irc.example.test', 'port': 6667})[0], 404, 'another port')
            for bad in ({}, {'host': 'irc.example.test'}, {'host': '', 'port': 6697},
                        {'host': 'irc.example.test', 'port': 0}, {'host': 'irc.example.test', 'port': '6697'}):
                self.assertEqual(post(bad)[0], 400, bad)
            self.assertEqual(post(fleet, jwt=None)[0], 401)
        finally:
            issuing.shutdown()
            issuing.server_close()
            worker.join()

    def test_managed_irc_hook_accepts_only_the_issued_passphrase(self):
        self.server.fixture.fleet = True
        self.server.irc_credential = True
        self.server.managed_irc = '1'
        fleet = {'host': 'irc.example.test', 'port': 6697}
        status, issued, _ = self.request('/me/irc-credential', body=fleet, method='POST')
        self.assertEqual(status, 200)
        for credentials, accepted in (
            ({'accountName': 'ada@fixture', 'passphrase': issued['password']}, True),
            ({'accountName': 'someone-else', 'passphrase': issued['password']}, False),
            ({'accountName': 'ada', 'passphrase': 'sirc1.not-issued'}, False),
        ):
            status, verdict, _ = self.request('/irc/authenticate', body=credentials, method='POST')
            self.assertEqual(status, 200)
            self.assertEqual(verdict['success'], accepted)
        self.server.managed_irc = 'credential-error'
        self.assertEqual(self.request('/me/irc-credential', body=fleet, method='POST')[0], 503)

    def test_decision_scenarios_leave_other_issue_reads_available(self):
        current = self.get('/decisions?status=accepted')['items'][0]
        self.assertEqual(self.request('/decisions/not-a-uuid')[0], 400)
        self.assertEqual(self.request('/decisions/' + str(uuid.uuid4()))[0], 404)
        self.assertEqual(self.request('/decisions', jwt=None)[0], 401)
        self.server.decision_scenario = 'missing'
        self.assertEqual(self.request('/decisions/' + current['supersedesId'])[0], 404)
        self.assertEqual(self.get('/decisions/' + current['id'])['supersedes'], current['supersedes'])
        self.assertEqual(len(self.get('/decisions?issue=SUB-1')['items']), 3)
        for scenario, status in (('forbidden', 403), ('unavailable', 503)):
            self.server.decision_scenario = scenario
            self.assertEqual(self.request('/decisions?issue=SUB-1')[0], status)
            self.assertEqual(self.request('/decisions/' + current['id'])[0], status)
            self.assertEqual(self.get('/issues/SUB-1')['identifier'], 'SUB-1')

    def test_cursor_paging_and_group_continuation(self):
        first = self.get('/issues?project=SUB&limit=1')
        second = self.get('/issues?' + urlencode({'project': 'SUB', 'limit': 1, 'cursor': first['nextCursor']}))
        self.assertNotEqual(first['items'][0]['id'], second['items'][0]['id'])
        self.assertEqual(self.request('/projects?' + urlencode({'cursor': first['nextCursor']}))[0], 400)
        groups = self.get('/issues/groups?project=SUB&groupBy=state&limitPerGroup=1')
        started = next(g for g in groups['groups'] if g['stateType'] == 'started')
        self.assertEqual(set(started), {'stateId', 'stateType', 'count', 'items', 'nextCursor'})
        self.assertEqual(started['count'], 2)
        continuation = self.get('/issues?' + urlencode({'project': 'SUB', 'stateId': started['stateId'],
                                                       'limit': 1, 'cursor': started['nextCursor']}))
        self.assertNotEqual(continuation['items'][0]['id'], started['items'][0]['id'])
        completed = next(g for g in groups['groups'] if g['stateType'] == 'completed')
        self.assertEqual((completed['count'], completed['items']), (1, []))
        counts = self.get('/issues/groups?groupBy=stateType&limitPerGroup=0')['groups']
        self.assertTrue(all(not g['items'] and g['stateId'] is None for g in counts))
        projects = self.get('/projects?limit=1')
        self.assertEqual(len(self.get('/projects?' + urlencode({'cursor': projects['nextCursor']}))['items']), 1)

    def test_root_comments_replies_and_posting_are_memory_only(self):
        root = self.get('/issues/SUB-1/comments')['items'][0]
        self.assertEqual(set(root), COMMENT_FIELDS)
        self.assertEqual((root['replyCount'], root['hasReplies']), (1, True))
        reply = self.get(f"/issues/SUB-1/comments/{root['id']}/replies")['items'][0]
        self.assertEqual(reply['actualAuthor']['displayName'], 'Grace Fixture')
        self.assertEqual(reply['parentCommentId'], root['id'])
        before = self.get('/issues/SUB-1')
        status, posted, _ = self.request('/issues/SUB-1/comments', {'body': 'Fixture\r\npost', 'parentCommentId': None})
        self.assertEqual(status, 201)
        self.assertEqual(set(posted), COMMENT_FIELDS)
        self.assertEqual(posted['body'], 'Fixture\npost')
        self.assertEqual(posted['actualAuthor']['userId'], self.get('/me')['userId'])
        self.assertGreaterEqual(posted['createdAt'], before['lastActivityAt'])
        self.assertIn(posted['id'], [c['id'] for c in self.get('/issues/SUB-1/comments')['items']])
        status, response, _ = self.request('/issues/SUB-1/comments', {'body': 'A new reply', 'parentCommentId': root['id']})
        self.assertEqual(status, 201)
        self.assertEqual(response['parentCommentId'], root['id'])
        self.assertEqual(self.get('/issues/SUB-1')['commentCount'], before['commentCount'] + 2)
        self.assertEqual(self.get('/issues/SUB-1')['version'], before['version'])
        self.assertEqual(self.get('/issues/SUB-1/activity')['items'][0]['kind'], 'comment.created')
        isolated = FIXTURE.Fixture()
        self.assertEqual(len(isolated.comments), 2)

    def test_post_has_no_idempotency_key(self):
        first = self.request('/issues/SUB-1/comments', {'body': 'Same text'})[1]
        second = self.request('/issues/SUB-1/comments', {'body': 'Same text'})[1]
        self.assertNotEqual(first['id'], second['id'])
        self.assertEqual(first['body'], second['body'])

    def test_issue_picker_routes_and_sparse_writes(self):
        users = self.get('/users?limit=1')
        self.assertIsNotNone(users['nextCursor'])
        people = self.get('/users')['items']
        self.assertEqual({p['kind'] for p in people}, {'human', 'agent'})
        self.assertTrue(all(l['state'] == 'active' for l in self.get('/labels?state=active')['items']))
        self.assertEqual(self.get('/projects/SUB')['estimateScale'], 'fibonacci')
        payload = dict(projectId=FIXTURE.uid('SUB'), title='Create fixture', summary='Keep the fixture work clear so the team can decide what to do.',
                       description='@[Ada Fixture](member:' + FIXTURE.ADA['userId'] + ')',
                       assigneeId=FIXTURE.AGENT['userId'], estimate=5, priority=3,
                       dueDate='2026-12-01', labelIds=[FIXTURE.uid('label')], parentId='SUB-1')
        status, created, _ = self.request('/issues', payload)
        self.assertEqual(status, 201)
        self.assertEqual(created['assignee']['kind'], 'agent')
        self.assertEqual(created['parent']['identifier'], 'SUB-1')
        patched = self.request('/issues/' + created['id'], dict(version=1, title='Edited fixture',
                               estimate=None, dueDate=None, assigneeId=None, labelIds=[]), method='PATCH')
        self.assertEqual(patched[0], 200)
        self.assertEqual(patched[1]['description'], payload['description'])
        self.assertEqual(patched[1]['version'], 2)
        self.assertIsNone(patched[1]['estimate'])
        self.assertEqual(patched[1]['labels'], [])
        conflict = self.request('/issues/' + created['id'], dict(version=1, title='Stale'), method='PATCH')
        self.assertEqual(conflict[0], 409)
        self.assertEqual(conflict[1]['currentVersion'], 2)

    def test_desktop_decision_lifecycle_keeps_each_revision(self):
        project = self.get('/projects/SUB')
        issue = self.get('/issues/SUB-2')
        previous = next(row for row in self.get('/decisions?project=SUB')['items'] if row['status'] == 'accepted')
        create = dict(projectId=project['id'], title='Use one relay console', decidedOn='2026-11-24',
                      decision='Route the review through one console.', why='Keep the review visible.',
                      tags=['review'], issueIds=[issue['id']], supersedesId=previous['id'])
        status, proposed, _ = self.request('/decisions', create, method='POST')
        self.assertEqual(status, 201)
        self.assertEqual(proposed['status'], 'proposed')
        path = '/decisions/' + proposed['id']
        self.server.decision_scenario = 'conflict'
        status, problem, _ = self.request(path, dict(version=1, title='Use the relay console'), method='PUT')
        self.assertEqual((status, problem['currentVersion']), (409, 2))
        self.assertEqual(self.get(path)['title'], create['title'])
        self.server.decision_scenario = 'normal'
        status, saved, _ = self.request(path, dict(version=2, title='Use the relay console'), method='PUT')
        self.assertEqual((status, saved['version']), (200, 3))
        status, accepted, _ = self.request(path + '/status', dict(version=3, status='accepted'), method='PUT')
        self.assertEqual((status, accepted['status']), (200, 'accepted'))
        self.assertEqual(self.get('/decisions/' + previous['id'])['status'], 'superseded')
        self.assertEqual(self.request(path, dict(version=4, title='Edit after accept'), method='PUT')[0], 409)
        revisions = self.get(path + '/revisions')['items']
        self.assertEqual([row['number'] for row in revisions], [4, 3, 2, 1])
        original = self.get(path + '/revisions/' + revisions[-1]['id'])['snapshot']
        self.assertEqual((original['title'], original['status']), (create['title'], 'proposed'))

    def test_desktop_can_attribute_and_reject_a_proposal(self):
        project = self.get('/projects/SUB')
        attributed = dict(projectId=project['id'], title='Review the route overlay',
                          decidedOn='2026-11-24', decision='Put the route overlay in the main view.',
                          madeByType='human', madeByUserId=FIXTURE.GRACE['userId'])
        self.assertEqual(self.request('/decisions', attributed, method='POST')[0], 400)
        attributed.update(evidenceKind='meeting', evidenceReference='Route review, 24 November')
        status, proposed, _ = self.request('/decisions', attributed, method='POST')
        self.assertEqual((status, proposed['madeByUserId']), (201, FIXTURE.GRACE['userId']))
        self.assertEqual(proposed['recordedByUserId'], self.get('/me')['userId'])
        path = '/decisions/' + proposed['id']
        status, rejected, _ = self.request(path + '/status', dict(version=1, status='rejected'), method='PUT')
        self.assertEqual((status, rejected['status']), (200, 'rejected'))
        self.assertEqual(self.request(path + '/status', dict(version=2, status='accepted'), method='PUT')[0], 409)

    def test_channels_tracker_writes_ready_for_agents_fleet_assignees_and_decisions(self):
        fleet = FIXTURE.FixtureServer(0, 'fixture-access', fleet=True)
        worker = threading.Thread(target=fleet.serve_forever, daemon=True)
        worker.start()
        self.addCleanup(worker.join)
        self.addCleanup(fleet.server_close)
        self.addCleanup(fleet.shutdown)

        def call(path, body=None, method=None):
            data = json.dumps(body).encode() if body is not None else None
            request = Request(fleet.origin + '/api/v1' + path, data=data, method=method,
                              headers={'Authorization': 'Bearer fixture-access', 'Content-Type': 'application/json'})
            try:
                response = urlopen(request, timeout=3)
            except HTTPError as error:
                response = error
            with response:
                return response.status, json.load(response)

        status, nav = call('/issues/NAV-3')
        self.assertEqual(status, 200)
        self.assertIsNone(nav['assignee'])
        status, flagged = call('/issues/NAV-3', dict(version=nav['version'], readyForAgents=True), 'PATCH')
        self.assertEqual((status, flagged['readyForAgents']), (200, True))
        status, assigned = call('/issues/NAV-3', dict(version=flagged['version'], assigneeId='fixture-agent-lark'), 'PATCH')
        self.assertEqual(status, 200)
        self.assertEqual(assigned['assignee']['displayName'], 'aurora-lark')
        self.assertFalse(assigned['readyForAgents'], 'an assignment clears the flag')
        status, refused = call('/issues/NAV-3', dict(version=assigned['version'], readyForAgents=True), 'PATCH')
        self.assertEqual(status, 400)
        self.assertIn('Remove the assignee', refused['detail'])
        decision = dict(projectId=nav['projectId'], title='Decode on a worker pool', decidedOn='2026-11-22',
                        decision='Decode tiles on a worker pool.', context='Recorded in Channels.',
                        issueIds=[nav['id']], evidenceKind='ircMessage', evidenceReference='IRC message m1',
                        evidenceExcerpt='mira: decode on a pool')
        status, logged = call('/decisions', decision)
        self.assertEqual(status, 201)
        self.assertEqual((logged['status'], logged['evidenceKind']), ('proposed', 'ircMessage'))
        listed = call('/decisions?issue=NAV-3')[1]['items']
        self.assertIn(logged['id'], [row['id'] for row in listed])

    def test_summary_is_required_on_create_and_cannot_be_cleared_by_patch(self):
        payload = dict(projectId=FIXTURE.uid('SUB'), title='Summary contract')
        self.assertEqual(self.request('/issues', payload)[0], 400)
        for summary in (None, '', ' ', 'x' * 301, 'Two\nparagraphs'):
            self.assertEqual(self.request('/issues', dict(payload, summary=summary))[0], 400)
            result = self.request('/issues/SUB-2', dict(version=1, summary=summary), method='PATCH')
            self.assertEqual(result[0], 400)
            self.assertIn('summary', result[1]['detail'])
        self.assertIsNone(self.get('/issues/SUB-4')['summary'])
        status, created, _ = self.request('/issues', dict(payload, summary='Keep the work clear so the team can act.'))
        self.assertEqual(status, 201)
        self.assertEqual(created['summary'], 'Keep the work clear so the team can act.')

    def test_create_has_no_idempotency_and_checks_filter_creator_project_and_title(self):
        payload = dict(projectId=FIXTURE.uid('SUB'), title='Exact fixture', summary='Explain the work so matching issues are easy to identify.')
        first = self.request('/issues', payload)[1]
        second = self.request('/issues', payload)[1]
        self.assertNotEqual(first['id'], second['id'])
        found = self.get('/issues?project=SUB&creator=me&q=Exact+fixture&includeArchived=true')['items']
        self.assertEqual({r['id'] for r in found}, {first['id'], second['id']})
        self.assertEqual(self.get('/issues?creator=unknown')['items'], [])
        self.assertEqual(self.get('/issues?project=OPS&q=Exact+fixture')['items'], [])

    def test_trackers_refuse_manual_state_and_estimate(self):
        for payload in [dict(stateId=FIXTURE.uid('SUBstarted')), dict(estimate=3)]:
            self.assertEqual(self.request('/issues/SUB-1', dict(version=1, **payload), method='PATCH')[0], 400)
            self.assertEqual(self.request('/issues', dict(projectId=FIXTURE.uid('SUB'), title='Tracker', summary='Show overall progress so the team can find unfinished work.', type='tracker', **payload))[0], 400)
        status, tracker, _ = self.request('/issues', dict(projectId=FIXTURE.uid('SUB'), title='Tracker', summary='Show overall progress so the team can find unfinished work.', type='tracker'))
        self.assertEqual(status, 201)
        self.assertEqual(tracker['state']['type'], 'backlog')
        self.assertIsNone(tracker['estimate'])
        self.assertEqual(self.request('/issues/SUB-1', dict(version=1, type='issue'), method='PATCH')[0], 409)

    def test_invalid_queries_unknown_routes_and_post_validation(self):
        for path in ['/issues?limit=0', '/issues?limit=201', '/issues?cursor=bad', '/issues?order=manual',
                     '/issues?activitySince=2026-11-16', '/issues?due=invalid', '/issues?type=design', '/issues/groups?groupBy=state',
                     '/issues/groups?groupBy=stateType&limit=1', '/issues/groups?groupBy=stateType&limitPerGroup=26']:
            self.assertEqual(self.request(path)[0], 400, path)
        for path in ['/auth/orgs', '/issues/missing', '/projects/BAD/workflow-states']:
            self.assertEqual(self.request(path)[0], 404, path)
        for payload in [{'body': ''}, {'body': ' '}, {'body': 'x' * 50001}, {'body': 3},
                        {'body': 'No draft IDs', 'mediaDraftId': 'fake'}, {'body': 'Reply', 'parentCommentId': 'missing'}]:
            self.assertEqual(self.request('/issues/SUB-1/comments', payload)[0], 400)
        root = self.get('/issues/SUB-1/comments')['items'][0]
        reply = self.get(f"/issues/SUB-1/comments/{root['id']}/replies")['items'][0]
        for path, parent in [('/issues/SUB-1/comments', reply['id']), ('/issues/OPS-1/comments', root['id'])]:
            self.assertEqual(self.request(path, {'body': 'Invalid reply', 'parentCommentId': parent})[0], 400)
        self.assertEqual(self.request('/issues/SUB-5/comments', {'body': 'Archived'})[0], 409)
        self.assertEqual(self.request('/issues', {'title': 'Missing project'})[0], 400)

    def test_notifications_cover_every_type_both_senders_read_state_and_several_days(self):
        first = self.get('/notifications?limit=25')
        self.assertEqual(len(first['items']), 25)
        rest = self.get('/notifications?limit=25&cursor=' + first['nextCursor'])
        self.assertIsNone(rest['nextCursor'])
        items = first['items'] + rest['items']
        self.assertEqual({item['type'] for item in items}, set(NOTIFICATION_TYPES))
        self.assertEqual({item['actorKind'] for item in items}, {'human', 'agent', None})
        self.assertEqual({item['isRead'] for item in items}, {True, False})
        days = {item['createdAt'][:10] for item in items}
        self.assertGreater(len(days), 7)
        self.assertEqual(items, sorted(items, key=lambda item: item['createdAt'], reverse=True))
        decision = next(item for item in items if item['decisionId'])
        self.assertTrue(decision['actionUrl'].startswith('/api/v1/decisions/' + decision['decisionId']))

    def test_notification_filters_match_the_unread_counts(self):
        counts = self.get('/notifications/unread-counts')
        self.assertEqual(counts['total'], sum(group['count'] for group in counts['groups']))
        unread = self.get('/notifications?unreadOnly=true&limit=200')['items']
        self.assertEqual(len(unread), counts['total'])
        repeated = self.get('/notifications?types=mentioned&types=issueAssigned&limit=200')['items']
        joined = self.get('/notifications?types=mentioned,issueAssigned&limit=200')['items']
        self.assertEqual(repeated, joined)
        self.assertEqual({item['type'] for item in joined}, {'mentioned', 'issueAssigned'})
        people = self.get('/notifications?from=people&limit=200')['items']
        self.assertTrue(all(item['actorKind'] == 'human' for item in people))
        important = self.get('/notifications?important=true&unreadOnly=true&limit=200')['items']
        self.assertTrue(all(item['type'] in ('mentioned', 'issueAssigned') or item['actorKind'] == 'human'
                            for item in important))
        self.assertFalse([item for item in important
                          if item['actorKind'] == 'agent' and item['type'] == 'issueCommentAdded'],
                         "an agent's comment alone is never important")
        for query in ('types=issueArchived', 'from=everyone', 'important=maybe'):
            self.assertEqual(self.request('/notifications?' + query)[0], 400)

    def test_marking_notifications_read_unread_and_every_match(self):
        first = self.get('/notifications?unreadOnly=true&limit=1')['items'][0]
        total = self.get('/notifications/unread-counts')['total']
        status, read, _ = self.request(f"/notifications/{first['id']}/read", {}, method='POST')
        self.assertEqual((status, read['isRead']), (200, True))
        self.assertEqual(self.get('/notifications/unread-counts')['total'], total - 1)
        status, unread, _ = self.request(f"/notifications/{first['id']}/unread", {}, method='POST')
        self.assertEqual((status, unread['isRead']), (200, False))
        agents = self.get('/notifications?unreadOnly=true&from=agents&types=issueCommentAdded&limit=200')
        status, marked, _ = self.request('/notifications/read-all',
                                         {'types': ['issueCommentAdded'], 'from': 'agents'}, method='POST')
        self.assertEqual((status, marked), (200, {'count': len(agents['items'])}))
        self.assertEqual(self.get('/notifications/unread-counts')['total'], total - len(agents['items']))
        status, everything, _ = self.request('/notifications/read-all', {}, method='POST')
        self.assertEqual((status, everything['count']), (200, total - len(agents['items'])))
        self.assertEqual(self.get('/notifications/unread-counts'), {'total': 0, 'groups': []})
        for body in ({'types': []}, {'from': 'everyone'}, {'important': 'yes'}, {'unreadOnly': True}):
            self.assertEqual(self.request('/notifications/read-all', body, method='POST')[0], 400)
        self.assertEqual(self.request(f'/notifications/{FIXTURE.uid("missing")}/read', {}, method='POST')[0], 404)

    def test_following_an_issue_shows_in_its_detail(self):
        self.assertEqual(self.get('/issues/SUB-2')['subscription'], {'subscribed': False, 'explicitChoice': False})
        status, change, _ = self.request('/issues/SUB-2/subscription', {'subscribed': True}, method='PUT')
        self.assertEqual(status, 200)
        self.assertEqual(change, {'issueId': FIXTURE.uid('SUB-2'), 'subscribed': True, 'explicitChoice': True})
        self.assertEqual(self.get('/issues/SUB-2')['subscription'], {'subscribed': True, 'explicitChoice': True})
        self.assertEqual(self.request('/issues/SUB-2/subscription', {'subscribed': 'yes'}, method='PUT')[0], 400)
        self.assertEqual(self.request('/issues/SUB-99/subscription', {'subscribed': True}, method='PUT')[0], 404)


def schema_shape(schema, schemas):
    if '$ref' in schema:
        return schema_shape(schemas[schema['$ref'].split('/')[-1]], schemas)
    if 'allOf' in schema:
        properties = {}
        for part in schema['allOf']:
            properties.update(schema_shape(part, schemas).get('properties', {}))
        return dict(type='object', properties=properties)
    if 'oneOf' in schema:
        return dict(schema_shape(schema['oneOf'][0], schemas), nullable=schema.get('nullable', False))
    if 'anyOf' in schema:
        options = [option for option in schema['anyOf'] if option.get('type') != 'null']
        return dict(schema_shape(options[0], schemas), nullable=len(options) < len(schema['anyOf']))
    return schema


def check_shape(value, schema, schemas):
    shape = schema_shape(schema, schemas)
    if not shape or (value is None and shape.get('nullable')):
        return
    kind = shape.get('type')
    if kind == 'object':
        assert isinstance(value, dict), value
        properties = shape.get('properties', {})
        assert set(value) == set(properties), (set(value) - set(properties), set(properties) - set(value))
        for key, item in value.items():
            check_shape(item, properties[key], schemas)
    elif kind == 'array':
        assert isinstance(value, list), value
        for item in value:
            check_shape(item, shape['items'], schemas)
    elif kind in ('string', 'integer', 'boolean', 'number'):
        check_scalar(value, shape)
    if 'enum' in shape:
        assert value in shape['enum'], value


def check_scalar(value, shape):
    types = {'string': (str,), 'integer': (int,), 'boolean': (bool,), 'number': (int, float)}
    assert isinstance(value, types[shape['type']]), value
    if shape['type'] in ('integer', 'number'):
        assert not isinstance(value, bool), value
    if shape.get('format') in ('guid', 'uuid'):
        assert str(uuid.UUID(value)) == value, value
    if shape.get('format') == 'date-time':
        assert datetime.fromisoformat(value.replace('Z', '+00:00')).tzinfo is not None, value
    if shape.get('format') == 'date':
        assert date.fromisoformat(value).isoformat() == value, value


def openapi_response_shapes(self):
    contract = json.loads(Path(self.openapi_path).read_text())
    cases = [('/me', '/me'), ('/projects?limit=200', '/projects'),
             ('/users', '/users'), ('/labels?state=active', '/labels'), ('/projects/SUB', '/projects/{projectRef}'),
             ('/projects/SUB/workflow-states', '/projects/{projectRef}/workflow-states'),
             ('/issues', '/issues'), ('/issues/groups?groupBy=stateType', '/issues/groups'),
             ('/issues/SUB-1', '/issues/{issueRef}'), ('/issues/SUB-2', '/issues/{issueRef}'),
             ('/issues/SUB-1/relations', '/issues/{issueRef}/relations'),
             ('/issues/SUB-1/activity', '/issues/{issueRef}/activity'),
             ('/issues/SUB-1/comments', '/issues/{issueRef}/comments')]
    cases += [('/notifications?limit=25', '/notifications'), ('/notifications/unread-counts',
              '/notifications/unread-counts')]
    root = self.get('/issues/SUB-1/comments')['items'][0]['id']
    cases.append((f'/issues/SUB-1/comments/{root}/replies', '/issues/{issueRef}/comments/{rootId}/replies'))
    for actual, template in cases:
        response = contract['paths']['/api/v1' + template]['get']['responses']['200']
        check_shape(self.get(actual), response['content']['application/json']['schema'], contract['components']['schemas'])
    response = contract['paths']['/api/v1/issues/{issueRef}/comments']['post']['responses']['201']
    status, posted, _ = self.request('/issues/SUB-1/comments', {'body': 'OpenAPI check'})
    self.assertEqual(status, 201)
    check_shape(posted, response['content']['application/json']['schema'], contract['components']['schemas'])

    notification = self.get('/notifications?limit=1')['items'][0]['id']
    for method, path, template, payload, code in [
        ('post', f'/notifications/{notification}/read', '/notifications/{notificationId}/read', {}, '200'),
        ('post', '/notifications/read-all', '/notifications/read-all', {'from': 'agents'}, '200'),
        ('put', '/issues/SUB-2/subscription', '/issues/{reference}/subscription', {'subscribed': True}, '200'),
        ('post', '/issues', '/issues', dict(projectId=FIXTURE.uid('SUB'), title='OpenAPI create', summary='Check the create contract so integrations send valid issues.'), '201'),
        ('patch', '/issues/SUB-2', '/issues/{issueRef}', dict(version=1, description='OpenAPI edit'), '200'),
    ]:
        status, value, _ = self.request(path, payload, method=method.upper())
        self.assertEqual(status, int(code))
        schema = contract['paths']['/api/v1' + template][method]['responses'][code]['content']['application/json']['schema']
        check_shape(value, schema, contract['components']['schemas'])


if __name__ == '__main__':
    if '--openapi' in sys.argv:
        index = sys.argv.index('--openapi')
        FixtureTests.openapi_path = sys.argv[index + 1]
        del sys.argv[index:index + 2]
        FixtureTests.test_openapi_response_shapes = openapi_response_shapes
    unittest.main()
