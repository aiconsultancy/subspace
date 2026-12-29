#!/usr/bin/env python3
"""Offline HTTP checks for the fixture's notifications and issue following.

Shares the fixture server and request helpers with test-subspace-api-test-server.py.
Works with python3 -I and uses only the stdlib.
"""

import importlib.util
from pathlib import Path
import unittest

SPEC = importlib.util.spec_from_file_location(
    'fixture_server_tests', Path(__file__).with_name('test-subspace-api-test-server.py'))
SERVER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(SERVER)

NOTIFICATION_TYPES = ('mentioned', 'issueCommentAdded', 'issueStateChanged', 'issueAssigned',
                      'decisionAnswerChanged', 'decisionCommentAdded')


class NotificationTests(SERVER.FixtureCase):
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

    def test_mention_has_a_comment_and_a_thread_to_reply_to(self):
        item = self.get('/notifications?limit=1')['items'][0]
        issue = '/issues/' + item['issueId']
        comment = self.get(issue + '/comments/' + item['commentId'])
        self.assertIn('connection', comment['body'])
        entries = self.get(issue + '/activity')['items']
        self.assertTrue(any(event.get('comment') == comment for event in entries))
        status, reply, _ = self.request(issue + '/comments', dict(body='Ready', parentCommentId=comment['id']),
                                        method='POST')
        self.assertEqual(status, 201)
        self.assertEqual(reply['parentCommentId'], comment['id'])

    def test_decision_notification_points_to_its_comment_and_thread(self):
        item = next(n for n in self.get('/notifications')['items'] if n['type'] == 'decisionCommentAdded')
        comments = '/decisions/' + item['decisionId'] + '/comments'
        root = self.get(comments + '/' + item['commentId'])
        self.assertIn(root, self.get(comments)['items'])
        reply = self.get(comments + '/' + root['id'] + '/replies')['items'][0]
        self.assertEqual(self.get(comments + '/' + reply['id']), reply)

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
        self.assertEqual(self.request(f'/notifications/{SERVER.FIXTURE.uid("missing")}/read', {}, method='POST')[0], 404)

    def test_following_an_issue_shows_in_its_detail(self):
        self.assertEqual(self.get('/issues/SUB-2')['subscription'], {'subscribed': False, 'explicitChoice': False})
        status, change, _ = self.request('/issues/SUB-2/subscription', {'subscribed': True}, method='PUT')
        self.assertEqual(status, 200)
        self.assertEqual(change, {'issueId': SERVER.FIXTURE.uid('SUB-2'), 'subscribed': True, 'explicitChoice': True})
        self.assertEqual(self.get('/issues/SUB-2')['subscription'], {'subscribed': True, 'explicitChoice': True})
        self.assertEqual(self.request('/issues/SUB-2/subscription', {'subscribed': 'yes'}, method='PUT')[0], 400)
        self.assertEqual(self.request('/issues/SUB-99/subscription', {'subscribed': True}, method='PUT')[0], 404)


if __name__ == '__main__':
    unittest.main()
