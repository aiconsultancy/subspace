"""Project evidence queries over the loopback issue evidence seeds."""

from collections import Counter
from datetime import datetime
import hashlib
import json
import re

from subspace_api_fixture_http import Problem, page


def route(fixture, path, query, milestones):
    match = re.fullmatch(r'/api/v1/projects/([^/]+)/evidence', path)
    if not match:
        return None
    if not fixture.issue_evidence.available:
        return 404, None
    project = next((p for p in fixture.projects if match[1].casefold()
                    in (p['key'].casefold(), p['id'])), None)
    if project is None:
        raise Problem(404, 'Project not found.')
    return 200, project_evidence(fixture, project, query, milestones(project['key']))


def choice(query, name, *options):
    value = query.get(name, [options[0]])[0]
    if value not in options:
        raise Problem(400, f'Invalid {name}.')
    return value


def reference(row, *fields):
    return {field: row[field] for field in ('id', *fields)} if row else None


def grouping(mode, tracker, milestone, order):
    if mode == 'none':
        return 'all', (0, '', 'all'), None, None
    if mode == 'tracker' and tracker:
        key = tracker['id']
        return key, (int(tracker['identifier'].rsplit('-', 1)[-1]),
                     tracker['identifier'], key), tracker, None
    if mode == 'milestone' and milestone:
        key = milestone['id']
        return key, (order[key], '', key), None, milestone
    return 'none', (float('inf'), '', 'none'), None, None


def state_matches(selected, issue):
    kind = issue['state']['type']
    return (selected == 'all' or (selected == 'completed' and kind == 'completed')
            or (selected == 'open' and kind not in ('completed', 'canceled', 'duplicate')))


def matches_entry(entry, author, text):
    agent = entry['createdBy'].get('agent') is not None
    return ((author == 'anyone' or agent == (author == 'agents'))
            and (not text or any(text in (entry[field] or '').lower() for field in ('title', 'note'))))


def newest(entry):
    at = datetime.fromisoformat(entry['createdAt'].replace('Z', '+00:00'))
    return at.timestamp(), entry['id']


def project_evidence(fixture, project, query, milestones):
    mode = choice(query, 'groupBy', 'tracker', 'milestone', 'none')
    state = choice(query, 'state', 'all', 'completed', 'open')
    author = choice(query, 'addedBy', 'anyone', 'people', 'agents')
    text = query.get('q', [''])[0].strip().lower()
    live = {row['id']: row for row in fixture.issues if not row.get('archivedAt')}
    milestones_by_id = {row['id']: row for row in milestones}
    order = {row['id']: index for index, row in enumerate(milestones)}
    evidence_by_issue = fixture.issue_evidence.snapshot_entries()
    totals, counts = Counter(), Counter()
    groups, rows = {}, []
    missing = 0
    for issue in live.values():
        if issue['projectId'] != project['id']:
            continue
        parent_row = live.get(issue['parentId'])
        parent = reference(parent_row, 'identifier', 'title')
        tracker = parent if parent_row and parent_row['type'] == 'tracker' else None
        milestone = reference(milestones_by_id.get(issue['milestoneId']), 'name')
        key, position, group_tracker, group_milestone = grouping(mode, tracker, milestone, order)
        totals[key] += 1
        if not state_matches(state, issue):
            continue
        entries = evidence_by_issue.get(issue['id'], [])
        if not entries:
            missing += issue['type'] != 'tracker' and issue['state']['type'] == 'completed'
            continue
        needle = '' if any(text in issue[field].lower() for field in ('identifier', 'title')) else text
        matching = [entry for entry in entries if matches_entry(entry, author, needle)]
        if not matching:
            continue
        counts[key] += 1
        groups[key] = (position, group_tracker, group_milestone)
        previews = sorted(matching, key=newest, reverse=True)[:6]
        row = reference(issue, 'identifier', 'title', 'type', 'state')
        writable = not project.get('archivedAt') and project.get('access', {}).get('canEditWork', True)
        row.update(parent=parent, milestone=milestone, groupKey=key, evidenceCount=len(matching),
                   latestEvidenceAt=previews[0]['createdAt'],
                   evidence=[dict(entry, canEdit=writable) for entry in previews])
        rows.append((position, -newest(previews[0])[0], issue['id'], row))
    if mode == 'none':
        groups['all'] = ((0, '', 'all'), None, None)
    items = [row for _, _, _, row in sorted(rows)]
    directory = [dict(key=key, tracker=tracker, milestone=milestone,
                      issuesWithEvidence=counts[key], issuesTotal=totals[key])
                 for key, (_, tracker, milestone) in sorted(groups.items(), key=lambda group: group[1][0])]
    summary = dict(issuesWithEvidence=len(items), entries=sum(row['evidenceCount'] for row in items),
                   completedWithoutEvidence=missing)
    revision = hashlib.sha256(json.dumps([items, directory, summary], sort_keys=True).encode()).hexdigest()
    return dict(summary=summary, groups=directory,
                **page(items, query, project['id'] + '/evidence', revision=revision))
