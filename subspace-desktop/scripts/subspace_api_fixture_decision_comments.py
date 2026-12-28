"""Answer changes and comments on the loopback fixture's accepted decision.

Read-only: the capture shows them, and writes answer 405 so a capture never
pretends one landed.
"""

from datetime import datetime, timedelta

from subspace_api_fixture_http import Problem, page


def member(person):
    return dict(userId=person['userId'], displayName=person['displayName'],
                available=True, kind=person['kind'])


def can_read(person):
    """A mention of an active member, as the API reports it."""
    return dict(userId=person['userId'], status='canRead', displayName=person['displayName'],
                role=person['kind'], reason=None)


# Someone who has left the organisation: the API names no one.
FORMER = '00000000-0000-4000-8000-0000000000f0'
NOT_MEMBER = dict(userId=FORMER, status='notMember', displayName=None, role=None, reason=None)


def stamp(now, minutes):
    at = datetime.fromisoformat(now.replace('Z', '+00:00')) - timedelta(minutes=minutes)
    return at.isoformat().replace('+00:00', 'Z')


def seed_conversation(detail, row, people, now):
    """Gives the decision one answer change, its flag and three comments."""
    ada, grace = people
    row['canChangeAnswer'] = True
    # The latest answer dates the decision, as the API reports it.
    row['answeredAt'] = detail['acceptedAt'] = stamp(now, 20)
    detail['answerChanges'] = [dict(
        id=f"{row['id']}-change-1",
        **{'from': dict(status='rejected', selectedOptionId=None, optionLabel=None,
                        answerNotes='A shared queue would let reviews slip.')},
        to=dict(status='accepted', selectedOptionId=None, optionLabel=None,
                answerNotes='Start with the shared queue and review it after a week.'),
        reason='The trial week showed reviews were not being missed.',
        changedBy=member(ada), changedAt=row['answeredAt'],
    )]

    def comment(key, author, body, minutes, parent=None, replies=0, edited=False, mentions=()):
        return dict(id=f"{row['id']}-comment-{key}", decisionId=row['id'], parentCommentId=parent,
                    authorUserId=author['userId'], author=member(author), body=body, version=1,
                    createdAt=stamp(now, minutes), editedAt=stamp(now, minutes - 1) if edited else None,
                    deletedAt=None, replyCount=replies, mentions=list(mentions))

    root = comment('1', grace, 'Should the queue have an owner each week?', 15, replies=1)
    reply = comment('2', ada, f"Yes. @[{grace['displayName']}](member:{grace['userId']}) "
                    'takes the first week.', 12, parent=root['id'], mentions=[can_read(grace)])
    second = comment('3', ada, 'Recorded the owner rota in the handover note, as '
                     f'@[Sam](member:{FORMER}) suggested.', 8, edited=True, mentions=[NOT_MEMBER])
    return dict(roots=[root, second], replies={root['id']: [reply]})


def decision_comments(conversation, method, suffix, query, decision_id):
    """Read a page of comments, a specific comment or a page of replies."""
    if method != 'GET':
        raise Problem(405, 'The fixture keeps its comments as they are.')
    if conversation is None:
        return page([], query, decision_id, maximum=100)
    if suffix == 'comments':
        return page(conversation['roots'], query, decision_id, maximum=100)
    root, _, rest = suffix.removeprefix('comments/').partition('/')
    if suffix == f'comments/{root}':
        rows = conversation['roots'] + [item for thread in conversation['replies'].values() for item in thread]
        found = next((item for item in rows if item['id'] == root), None)
        if found is None:
            raise Problem(404, 'Comment not found.')
        return found
    if rest != 'replies':
        raise Problem(404, 'Route not found.')
    return page(conversation['replies'].get(root, []), query, root, maximum=100)
