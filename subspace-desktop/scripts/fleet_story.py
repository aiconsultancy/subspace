"""What the fleets of the Stargate Fleet API fixture (fleet_api_test_server.py) are made of.

A `Story` is one fictional fleet: aurora in fleet_aurora_data.py, or the web
app's Example fleet in fleet_sample_data.py. The functions build its parts in
the shapes of Stargate's `src/api/v1/types.ts`.
"""

from typing import NamedTuple

M = 60_000


def text_change(path, status, additions, deletions, *patches):
    return dict(path=path, previousPath=None, status=status, additions=additions, deletions=deletions), patches, {}


def binary_change(path, status, old, new=None):
    sides = {'old': old} if new is None else {'old': old, 'new': new}
    return (dict(path=path, previousPath=None, status=status, additions=None, deletions=None,
                 binary=True, size=len(sides.get('new', old))), (), sides)


def checkout(project, committed=(), working=()):
    """A crew member's checkout: its project and the changed files of each diff mode."""
    return project, {'branch': sorted(committed + working, key=lambda entry: entry[0]['path']),
                     'committed': committed, 'working': working}


class Clock:
    """Task ids and times for one fleet."""

    def __init__(self, now):
        self.now = now
        self.serial = 4100

    def ago(self, minutes):
        return self.now - round(minutes * M)

    def task_id(self):
        self.serial += 1
        return f'task-{self.serial}'


def task(clock, status, summary, phase='', progress='', created=None, started=None, finished=None):
    return dict(id=clock.task_id(), status=status, kind='assignment', summary=summary, phase=phase,
                progress=progress, createdAt=created if created is not None else started if started is not None else finished,
                startedAt=started, updatedAt=finished if finished is not None else started if started is not None else created,
                finishedAt=finished)


def running(clock, summary, phase, progress, minutes):
    return task(clock, 'running', summary, phase, progress, created=clock.ago(minutes + 2), started=clock.ago(minutes))


def waiting(clock, summary, minutes):
    return task(clock, 'queued', summary, 'Waiting for a worker slot', created=clock.ago(minutes))


def done(clock, summary, minutes_ago, took, status='completed'):
    finished = clock.ago(minutes_ago)
    phase = {'completed': 'Done', 'abandoned': 'Abandoned', 'cancelled': 'Cancelled'}.get(status, 'No confirmed outcome')
    return task(clock, status, summary, phase, created=finished - (took + 3) * M,
                started=finished - took * M, finished=finished)


def git(clock, branch, head, ahead, behind, changed, repository, base='origin/main'):
    return dict(branch=branch, head=head, base=base, ahead=ahead, behind=behind, changedFiles=changed,
                repository=repository, checkedAt=clock.ago(0.2))


def pull(repository, number, title, state, checks):
    return dict(number=number, url=f'https://github.com/{repository}/pull/{number}', title=title, state=state, checks=checks)


def context(project, current=None, queued=(), recent=(), git_state=None, pr=None, observed=False,
            provisioned='ready', known=False, recent_count=None):
    row = dict(project=project, activity='idle', provisioned=provisioned, observed=observed, current=current,
               queuedCount=len(queued), queued=list(queued), lastOutcome=recent[0] if recent else None,
               recent=list(recent), recentCount=recent_count or len(recent), git=git_state, pullRequest=pr)
    if known or pr is not None:
        row['pullRequestKnown'] = True
    return row


def context_activity(row):
    current = row['current']
    if current and current['status'] in ('running', 'dispatching', 'cancelling'):
        return 'running'
    last = row['lastOutcome']
    if (current and current['status'] == 'uncertain') or (not current and last and last['status'] == 'uncertain'):
        return 'uncertain'
    if not current and row['queuedCount'] > 0:
        return 'queued'
    return 'idle' if row['provisioned'] == 'ready' else 'unprovisioned'


RANK = dict(running=0, uncertain=1, queued=2, idle=3, unprovisioned=4)


def derive_member(member):
    """The member's derived state from its contexts, as Stargate's projection does."""
    for row in member['contexts']:
        row['activity'] = context_activity(row)
        row['queuedCount'] = max(row['queuedCount'], len(row['queued']))
        row['lastOutcome'] = row['recent'][0] if row['recent'] else None
        row['recentCount'] = max(row['recentCount'], len(row['recent']))
    primary = sorted(member['contexts'], key=lambda row: RANK[row['activity']])[0] if member['contexts'] else None
    member['activity'] = primary['activity'] if primary else 'unprovisioned'
    if member['activity'] == 'running':
        member['since'] = primary['current']['startedAt']
    elif member['activity'] == 'uncertain':
        member['since'] = (primary['current'] or primary['lastOutcome'])['updatedAt']
    elif member['activity'] == 'queued':
        member['since'] = min(row['createdAt'] for row in primary['queued'])
    elif member['activity'] == 'idle' and primary['lastOutcome']:
        member['since'] = primary['lastOutcome']['finishedAt']
    member['idleSince'] = member['since'] if member['activity'] == 'idle' else None
    return member


def member(member_id, name, role, contexts, model='gpt-6.2-sol', backend='opencode', subagents=(), since=None):
    return derive_member(dict(id=member_id, name=name, role=role, model=model, backend=backend, activity='idle',
                              since=since, idleSince=None, contexts=list(contexts), subagents=list(subagents)))


def feature(key, label, enabled, default=False, value=None):
    row = dict(key=key, label=label, enabled=enabled, defaultEnabled=default)
    if value is not None:
        row['value'] = value
    return row


def ship_features(transport, peers):
    common = [feature('crewActivity', 'Crew activity', True, False, 'summary'),
              feature('fleetPolicy', 'Fleet policy', True), feature('fleetControl', 'Fleet control', True),
              feature('fleetControl.reviews', 'Fleet reviews', True), feature('waiting', 'Turn waiting notices', True, True)]
    if transport == 'irc':
        return [feature('irc.tls', 'IRC TLS', True, True), feature('irc.sasl', 'IRC authentication', True, True),
                feature('irc.channelRequests', 'IRC channel requests', True, True, 'mention'),
                feature('irc.liveProgress', 'Live IRC request progress', True, True),
                feature('irc.peerCaptains', 'IRC peer captains', peers),
                feature('irc.crew', 'IRC crew connections', True),
                feature('irc.audit', 'IRC direct message audit', False)] + common
    return [feature('slack.threadContext', 'Slack thread context', True, True),
            feature('slack.peerCaptains', 'Slack peer captains', peers),
            feature('slack.captainPost', 'Slack captain posting', True),
            feature('slack.health', 'Slack health command', False)] + common


def request_progress(clock, first, stages):
    return [dict(request=first + index, stage=stage, observedAt=clock.ago(minutes), disconnected=False,
                 stale=False, status=status, failure=None)
            for index, (stage, minutes, status) in enumerate(stages)]


def captain(clock, captain_id, name, transport, backend, queue_counts, since_minutes, requests=None,
            model='claude-opus-5-5'):
    # derive_ship sets the activity from the crew; `since` is when it last changed.
    row = dict(id=captain_id, name=name, role='captain', transport=transport, backend=backend,
               model=model, reasoningEffort='high', queue=queue_counts,
               activity=None, since=clock.ago(since_minutes))
    if requests is not None:
        row['requests'] = requests
    return row


def queue_counts(queued, running_jobs, done_jobs, failed=0, responding=0):
    return dict(queued=queued, running=running_jobs, responding=responding, done=done_jobs, failed=failed)


def ship(ship_id, name, captain_row, repository, crew, peers=False):
    return dict(id=ship_id, name=name, captain=captain_row, repository=repository, available=True,
                crew=dict(people=0, busy=0, queued=0), features=ship_features(captain_row['transport'], peers),
                crewMembers=crew)


def derive_ship(detail, now):
    members = detail['crewMembers']
    busy = sum(entry['activity'] == 'running' for entry in members)
    queued = sum(row['queuedCount'] for entry in members for row in entry['contexts'])
    detail['crew'].update(people=len(members), busy=busy, queued=queued)
    activity = 'running' if busy else 'queued' if queued else 'idle'
    previous = detail['captain']['activity']
    detail['captain']['activity'] = activity
    if previous is not None and previous != activity:
        detail['captain']['since'] = now
    detail['captain']['queue'] = dict(detail['captain']['queue'], running=busy, queued=queued)
    return detail


class Activity(NamedTuple):
    """What an officer's running turn reads, checks and says."""
    model: str
    suite: str
    check: str
    thought: str
    path: str
    read: str
    text: str


class Story(NamedTuple):
    """Who is in a fictional fleet and what they do: all that one fleet says and another does not."""
    name: str
    hostname: str
    admiral: tuple  # its registration id, name, backend and model
    ships: tuple  # one builder for each ship, given the fleet's Clock
    checkouts: dict  # `checkout` by ship and member id, for the crew whose diff can be read
    activity: Activity
    tick: float  # seconds between simulated changes, unless the server is given others
