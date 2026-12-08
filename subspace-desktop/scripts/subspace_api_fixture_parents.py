"""Candidate filtering for the parent picker in the loopback fixture."""

from subspace_api_fixture_http import Problem


def eligible_parent(row, by_id, moving_id):
    seen = set()
    while row:
        row_id = row['id']
        if row_id == moving_id or row_id in seen or row['archivedAt']:
            return False
        seen.add(row_id)
        row = by_id.get(row['parentId'])
    return True


def parent_candidates(fixture, rows, parent_for):
    moving = fixture.find_issue(parent_for) if parent_for != 'new' else None
    if parent_for != 'new' and moving is None:
        raise Problem(404, 'Issue not found.')
    moving_id = moving['id'] if moving else None
    by_id = {row['id']: row for row in fixture.issues}
    return [row for row in rows if eligible_parent(row, by_id, moving_id)]
