"""The signed-in fixture person's notifications, their unread counts and issue following.

Ada receives every notification. Grace (a person), Orbit (an agent) and no one (a change the
service made) send them, over every type, across more than a week and more than one page.
"""

import re
import uuid
from datetime import datetime, timedelta, timezone

from subspace_api_fixture_http import Problem, page

TYPES = ('mentioned', 'issueCommentAdded', 'issueStateChanged', 'issueAssigned',
         'decisionAnswerChanged', 'decisionCommentAdded')
NAMES_THE_PERSON = ('mentioned', 'issueAssigned')
MESSAGES = {
    'mentioned': ' mentioned you.',
    'issueAssigned': ' assigned you an issue.',
    'issueCommentAdded': ' commented on an issue you follow.',
    'issueStateChanged': ' changed the state of an issue you follow.',
    'decisionAnswerChanged': ' changed a decision answer.',
    'decisionCommentAdded': ' commented on a decision.',
}
ROUTE = re.compile(r'/api/v1/notifications(?:/([^/]+)(?:/(read|unread))?)?')
SUBSCRIPTION = re.compile(r'/api/v1/issues/([^/]+)/subscription')

# (minutes ago, type, sender, record, read). The record is an issue identifier or a decision's
# index among the seeded decisions. The rows span today, yesterday, earlier this week, last week
# and older, so every day group shows whatever day the fixture starts on.
SEED = (
    (6, 'mentioned', 'grace', 'SUB-2', False),
    (14, 'issueCommentAdded', 'orbit', 'SUB-1', False),
    (22, 'decisionCommentAdded', 'grace', 1, False),
    (35, 'issueStateChanged', 'orbit', 'SUB-3', False),
    (48, 'issueAssigned', 'orbit', 'SUB-4', False),
    (61, 'issueCommentAdded', 'grace', 'SUB-2', False),
    (75, 'decisionAnswerChanged', 'orbit', 2, False),
    (90, 'issueStateChanged', None, 'SUB-1', True),
    (120, 'issueCommentAdded', 'orbit', 'OPS-1', False),
    (150, 'mentioned', 'orbit', 0, True),
    (200, 'issueCommentAdded', 'orbit', 'SUB-4', True),
    (260, 'issueStateChanged', 'grace', 'SUB-2', True),
    (60 * 26, 'issueAssigned', 'grace', 'SUB-1', False),
    (60 * 27, 'issueCommentAdded', 'orbit', 'SUB-3', False),
    (60 * 28, 'decisionCommentAdded', 'orbit', 1, True),
    (60 * 30, 'issueStateChanged', 'orbit', 'SUB-4', False),
    (60 * 31, 'mentioned', 'grace', 'SUB-3', True),
    (60 * 33, 'issueCommentAdded', 'grace', 'OPS-1', True),
    (60 * 35, 'decisionAnswerChanged', 'grace', 0, False),
    (60 * 38, 'issueCommentAdded', 'orbit', 'SUB-2', True),
)
DAYS = (3, 4, 6, 8, 9, 11, 13, 16, 20, 27)


def uid(name):
    return str(uuid.uuid5(uuid.NAMESPACE_URL, 'https://fixture.example.test/notification/' + name))


def stamp(at):
    return at.isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def seed_rows():
    """The fixed rows, then one or two a day for older days so the list needs more than one page."""
    rows = list(SEED)
    for index, days in enumerate(DAYS):
        for offset, (kind, sender, record) in enumerate((
                (TYPES[index % len(TYPES)], ('grace', 'orbit', None)[index % 3], ('SUB-1', 'SUB-2', 'SUB-3')[index % 3]),
                ('issueCommentAdded', 'orbit', 'SUB-4'))):
            record = index % 3 if kind.startswith('decision') else record
            rows.append((60 * 24 * days + 90 * offset, kind, sender, record, index % 4 != 0))
    return rows


def notification(index, row, people, issues, decisions, now):
    minutes, kind, sender, record, read = row
    actor = people.get(sender)
    if isinstance(record, int):
        decision = decisions[record % len(decisions)]
        issue_id = decision['issues']['items'][0]['id'] if decision['issues']['items'] else None
        title, decision_id = decision['title'], decision['id']
    else:
        found = next(item for item in issues if item['identifier'] == record)
        title, issue_id, decision_id = found['title'], found['id'], None
    comment = kind.endswith('CommentAdded') or kind == 'mentioned'
    comment_id = uid(f'comment-{index}') if comment else None
    if decision_id:
        entity = ('DecisionComment', comment_id) if comment_id else ('Decision', decision_id)
        url = f'/api/v1/decisions/{decision_id}' + (f'/comments/{comment_id}' if comment_id else '')
    else:
        entity = ('IssueComment', comment_id) if comment_id else ('Issue', issue_id)
        url = f'/api/v1/issue-comments/{comment_id}/location' if comment_id else f'/api/v1/issues/{issue_id}'
    name = actor['displayName'] if actor else 'Subspace'
    return dict(
        id=uid(f'item-{index}'), type=kind, title=title, body=name + MESSAGES[kind], isRead=read,
        createdAt=stamp(now - timedelta(minutes=minutes)), actionUrl=url, relatedEntityType=entity[0],
        relatedEntityId=entity[1], issueId=issue_id, decisionId=decision_id, commentId=comment_id,
        actorUserId=actor['userId'] if actor else None, actorKind=actor['kind'] if actor else None,
        changeId=uid(f'change-{index}'))


def sender_group(item):
    return 'people' if item['actorKind'] == 'human' else 'agents'


def important(item):
    return item['type'] in NAMES_THE_PERSON or sender_group(item) == 'people'


class NotificationStore:
    """Ada's notifications and which issues she follows, held in memory."""

    def __init__(self, people, issues, decisions):
        now = datetime.now(timezone.utc)
        rows = sorted(seed_rows(), key=lambda row: row[0])
        self.items = [notification(index, row, people, issues, decisions, now)
                      for index, row in enumerate(rows)]
        self.issues = issues
        self.subscriptions = {}

    def matching(self, filters):
        types, sender, wanted = filters
        return [item for item in self.items
                if (not types or item['type'] in types)
                and (sender is None or sender_group(item) == sender)
                and (not wanted or important(item))]

    def unread_counts(self):
        groups = {}
        for item in self.items:
            if not item['isRead']:
                key = (item['type'], sender_group(item))
                groups[key] = groups.get(key, 0) + 1
        return dict(total=sum(groups.values()), groups=[
            dict(type=kind, count=count, **{'from': sender}) for (kind, sender), count in sorted(groups.items())])

    def find(self, notification_id):
        found = next((item for item in self.items if item['id'] == notification_id), None)
        if found is None:
            raise Problem(404, 'Notification not found.')
        return found

    def subscription(self, issue_id):
        subscribed = self.subscriptions.get(issue_id)
        return dict(subscribed=bool(subscribed), explicitChoice=subscribed is not None)

    def subscribe(self, row, body):
        if set(body) != {'subscribed'} or not isinstance(body['subscribed'], bool):
            raise Problem(400, 'subscribed must be true or false.')
        self.subscriptions[row['id']] = body['subscribed']
        return dict(issueId=row['id'], **self.subscription(row['id']))


def query_filters(query):
    types = [name for value in query.get('types', []) for name in value.split(',') if name]
    sender = query.get('from', [None])[0]
    wanted = query.get('important', ['false'])[0]
    return checked_filters(types, sender, wanted == 'true' if wanted in ('true', 'false') else None)


def body_filters(body):
    if not isinstance(body, dict) or set(body) - {'types', 'from', 'important'}:
        raise Problem(400, 'Only types, from and important may narrow Mark read.')
    types = body.get('types', None)
    if types is not None and (not isinstance(types, list) or not types):
        raise Problem(400, 'types must name at least one type.')
    wanted = body.get('important', False)
    return checked_filters(types or [], body.get('from'), wanted if isinstance(wanted, bool) else None)


def checked_filters(types, sender, wanted):
    if any(name not in TYPES for name in types):
        raise Problem(400, 'types must be notification types.')
    if sender not in (None, 'people', 'agents'):
        raise Problem(400, 'from must be people or agents.')
    if wanted is None:
        raise Problem(400, 'important must be true or false.')
    return types, sender, wanted


def discard_body(handler):
    """Mark read and unread take no body; a client may still send an empty object."""
    size = int(handler.headers.get('Content-Length', '0') or 0)
    if size:
        handler.rfile.read(size)


def notification_route(handler, method, path, query):
    """The notification and subscription routes, or None for any other path."""
    store = handler.server.notifications
    subscription = SUBSCRIPTION.fullmatch(path)
    if subscription and method == 'PUT':
        row = handler.server.fixture.find_issue(subscription[1])
        if row is None:
            raise Problem(404, 'Issue not found.')
        return 200, store.subscribe(row, handler.read_json())
    match = ROUTE.fullmatch(path)
    if not match:
        return None
    segment, state = match[1], match[2]
    if method == 'GET' and segment is None:
        rows = store.matching(query_filters(query))
        if query.get('unreadOnly', ['false'])[0] == 'true':
            rows = [item for item in rows if not item['isRead']]
        return 200, page(rows, query, 'notifications')
    if method == 'GET' and segment == 'unread-counts' and state is None:
        return 200, store.unread_counts()
    if method == 'POST' and segment == 'read-all' and state is None:
        unread = [item for item in store.matching(body_filters(handler.read_json())) if not item['isRead']]
        for item in unread:
            item['isRead'] = True
        return 200, dict(count=len(unread))
    if method == 'POST' and state is not None:
        discard_body(handler)
        item = store.find(segment)
        item['isRead'] = state == 'read'
        return 200, item
    raise Problem(404, 'Route not found.')
