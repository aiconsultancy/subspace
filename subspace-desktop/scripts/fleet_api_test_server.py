#!/usr/bin/env python3
"""Loopback-only, memory-only Stargate Fleet API v1 fixture.

Serves the fictional `aurora` fleet of the repository's demo world (the
Fallow Reach rehearsal and its NAV, MAP, WARP and RELAY issues) in the
shapes of Stargate's `src/api/v1/types.ts`: GET /api/v1/fleet, the ship and
crew routes and the /api/v1/events stream, which sends `fleet` and one
`ship` per ship on connect, then activity as the crew works, `host` every
ten seconds and `heartbeat` every fifteen. Every name, host, repository and
token is invented. Never calls upstream services.

Crew diff routes provide a paged checkout for Lark's Wren, a clean
checkout for Lark's Talon, and no checkout for Castor's Corvin. The
ordinary fleet, ship and crew reads and --snapshot keep their old shapes.

  python3 scripts/fleet_api_test_server.py --port 0 --token fixture-fleet
  python3 scripts/fleet_api_test_server.py --port 0 --refuse-events  # 503, as with eight streams open
  python3 scripts/fleet_api_test_server.py --port 0 --log-requests   # one line per request
  python3 scripts/fleet_api_test_server.py --snapshot   # one JSON document
  python3 scripts/fleet_api_test_server.py --port 0 --engineer halted  # with a fictional Engineer status
  python3 scripts/fleet_api_test_server.py --port 0 --sample-data    # the Example fleet

--sample-data serves the Example fleet of the web app's sample data
(scripts/fleet_sample_data.py) in place of `aurora`, and keeps it still: the
simulation and the Engineer states tell aurora's story.

--engineer adds the fleet document's optional `engineer` field, a fictional
version 1 Engineer status (healthy, canary, halted or deferred), to
GET /api/v1/fleet and every `fleet` event. The default, omitted, sends no
field, as an older gateway does, so the fleet keeps its old shape.

--log-requests prints each request's method, path and status with a
fingerprint of its Authorization header (`auth=none`, or `auth=` and the
first 12 hex digits of the header's SHA-256), never the header itself, so a
capture can show which token reached the fixture. Control characters in the
method and path are escaped, and a malformed request logs `-` for them.
"""

import argparse
import base64
import copy
import hashlib
import hmac
import json
import queue
import random
import re
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent))  # python3 -I leaves it out

from fleet_aurora_data import AURORA, NAVIGATION, POOL, QUILL_PREVIEW, QUILL_PROGRESS
from fleet_sample_data import EXAMPLE
from fleet_story import (Clock, context, derive_member, derive_ship, feature, git, member, pull, queue_counts,
                         request_progress, running, task)

GiB = 1024 ** 3
HOST_INTERVAL = 10
HEARTBEAT_INTERVAL = 15
QUILL_ROUTE = ('aurora-lark', 'quill')
QUILL_OVERSIZE = (128 << 20) + 1
QUILL_CHECKOUT_DELAY_MS = 3000
# Stargate's default browser origins: macOS web Spaces and WebView2 hosts.
ORIGINS = (re.compile(r'subspace://[a-z0-9-]+'), re.compile(r'https://subspace\.[a-z0-9-]+'))

# Deliberately short pages make continuation controls reachable in captures.
DIFF_LIST_LIMIT = 3
DIFF_BYTES_LIMIT = 96
DIFF_BASE = 'e19c4f0' + '0' * 33


def diff_fingerprint(ship_id, member_id, git_state):
    # The fixture contents and base are fixed; the simulation can change HEAD.
    value = (ship_id, member_id, git_state['branch'], git_state['head'], DIFF_BASE)
    return hashlib.sha256(json.dumps(value).encode()).hexdigest()


def ship_event(detail, checkouts):
    """Add the checkout fingerprint to SSE only, not to legacy HTTP reads."""
    detail = copy.deepcopy(detail)
    for who in detail['crewMembers']:
        key = (detail['id'], who['id'])
        if key not in checkouts:
            continue
        for row in who['contexts']:
            if row['git'] and row['project'] == checkouts[key][0]:
                row['git']['fingerprint'] = diff_fingerprint(*key, row['git'])
    return 'ship', detail


def page_cursor(*scope):
    return hashlib.sha256(json.dumps(scope).encode()).hexdigest()


def inline_file(entry, fingerprint, mode):
    metadata, patches, _ = entry
    file = dict(metadata, patch=patches[0] if patches else None)
    if len(patches) > 1:
        file['patchNextPage'] = page_cursor(fingerprint, mode, file['path'], 'patch')
    return file


def diff_file(entry, fingerprint, mode, page=None, side=None):
    metadata, patches, sides = entry
    scope = (fingerprint, mode, metadata['path'])
    file = dict(metadata, patch=None)
    result = dict(fingerprint=fingerprint, file=file)
    if sides:
        if side is None:
            side = 'old' if file['status'] == 'removed' else 'new'
        if side not in sides:
            return 404, None
        data = sides[side]
        offset = next((i for i in range(DIFF_BYTES_LIMIT, len(data), DIFF_BYTES_LIMIT)
                       if page == page_cursor(*scope, side, i)), None) if page is not None else 0
        if offset is None:
            return 400, None
        chunk = data[offset:offset + DIFF_BYTES_LIMIT]
        content = dict(side=side, encoding='base64', offset=offset, size=len(data),
                       data=base64.b64encode(chunk).decode('ascii'))
        end = offset + len(chunk)
        if end < len(data):
            content['nextPage'] = page_cursor(*scope, side, end)
        result['content'] = content
    elif side is not None:
        return 400, None
    elif page is None:
        result['file'] = inline_file(entry, fingerprint, mode)
    elif len(patches) > 1 and page == page_cursor(*scope, 'patch'):
        file['patch'] = patches[1]
    else:
        return 400, None
    return 200, result


def diff_list(entries, fingerprint, mode, cursor):
    continuation = page_cursor(fingerprint, mode, 'files')
    if cursor is not None and (cursor != continuation or len(entries) <= DIFF_LIST_LIMIT):
        return None
    start = DIFF_LIST_LIMIT if cursor is not None else 0
    end = start + DIFF_LIST_LIMIT
    files = [inline_file(entry, fingerprint, mode) for entry in entries[start:end]]
    value = dict(total=len(entries), additions=sum(entry[0]['additions'] or 0 for entry in entries),
                 deletions=sum(entry[0]['deletions'] or 0 for entry in entries), files=files)
    if end < len(entries):
        value['nextPage'] = continuation
    return value


def crew_diff(fleet, ship_id, member_id, file_route, query):
    params = parse_qs(query, keep_blank_values=True)
    keys = {'project', 'mode', 'page'} | ({'path', 'at', 'side'} if file_route else set())
    if not params.keys() <= keys or any(len(values) != 1 or not values[0] for values in params.values()):
        return 400, None
    args = {key: values[0] for key, values in params.items()}
    mode = args.get('mode', 'branch')
    project = args.get('project')
    if mode not in ('branch', 'committed', 'working') or args.get('side') not in (None, 'old', 'new'):
        return 400, None
    path = args.get('path', '')
    if file_route and ('at' not in args or not valid_diff_path(path)):
        return 400, None
    fixture_project, modes = fleet.story.checkouts.get((ship_id, member_id), (None, None))
    if fixture_project is None or project not in (None, fixture_project):
        return 404, None
    member = fleet.crew(ship_id, member_id)['member']
    git_state = next(row['git'] for row in member['contexts'] if row['project'] == fixture_project)
    fingerprint = diff_fingerprint(ship_id, member_id, git_state)
    entries = modes[mode]
    if file_route:
        if args['at'] != fingerprint:
            return 409, None
        entry = next((entry for entry in entries if entry[0]['path'] == path), None)
        return diff_file(entry, fingerprint, mode, args.get('page'), args.get('side')) if entry else (404, None)
    value = diff_list(entries, fingerprint, mode, args.get('page'))
    if value is None:
        return 400, None
    return 200, dict(value, ship=ship_id, member=member_id, project=project, mode=mode,
                     branch=git_state['branch'], head=git_state['head'].ljust(40, '0'),
                     base={'ref': git_state['base'], 'commit': DIFF_BASE}, fingerprint=fingerprint,
                     unstable=False)


def valid_diff_path(path):
    return (all(part not in ('', '.', '..', '.git') for part in path.split('/'))
            and '\\' not in path and all(ch.isprintable() for ch in path))


def gateway_features():
    return [feature('dashboard', 'Dashboard', True), feature('dashboard.groupAccess', 'Shared dashboard socket', False),
            feature('api', 'Fleet API', True), feature('api.crewDiffs', 'Crew diffs', True, True),
            feature('api.agentActivity', 'Officer activity', True, True),
            feature('cronjobs', 'File-backed cron', True),
            feature('waiting', 'Turn waiting notices', True, True), feature('transcription', 'Transcription', False),
            feature('notifications.updateNotice', 'Update notices', True),
            feature('quotaWatch', 'Quota watch', True, False, 'anthropic, openai'),
            feature('maintenance', 'Nightly maintenance', True), feature('maintenance.drain', 'Maintenance drain', True),
            feature('maintenance.cleanup', 'Worktree cleanup', True),
            feature('maintenance.report', 'Maintenance reports', True),
            feature('maintenance.components.stargate', 'Stargate updates', True),
            feature('maintenance.components.models', 'Model updates', False),
            feature('maintenance.stargate.requireTreeCheck', 'Release archive tree check', True, True)]


def officer_activity(agent, backend, started, query, activity):
    """A stable running turn and a tool log too large for one item page."""
    def item(identifier, seq, kind, status, **fields):
        return dict(id=identifier, seq=seq, kind=kind, status=status,
                    startedAt=started + seq * 1000, updatedAt=started + seq * 1000, **fields)

    turn_id = 'turn-chart-preview'
    large = item('i4', 4, 'tool', 'completed', callId='call-check', name='run_checks',
                 input={'suite': activity.suite}, executed=True,
                 content=[{'type': 'text', 'text': f'{activity.check}\n' * 2800}])
    raw = json.dumps(large, separators=(',', ':'), ensure_ascii=True)
    page_size = 64 * 1024
    pages = (len(raw) + page_size - 1) // page_size
    if not set(query) <= {'turn', 'item', 'page'} or any(len(values) != 1 for values in query.values()):
        return 400, dict(error='Invalid activity query.')
    if query.get('turn', [turn_id])[0] != turn_id:
        return 404, dict(error='Unknown turn.')
    if 'item' in query or 'page' in query:
        if query.get('item') != [large['id']]:
            return 404, dict(error='Unknown item.')
        page_text = query.get('page', ['0'])[0]
        if not page_text.isascii() or not page_text.isdecimal() or len(page_text) > 10:
            return 400, dict(error='Invalid activity page.')
        page = int(page_text)
        if page >= pages:
            return 404, dict(error='Unknown activity page.')
        start = page * page_size
        return 200, dict(agent=agent, turn=turn_id, item=large['id'], seq=large['seq'],
                         page=page, pages=pages, bytes=len(raw), data=raw[start:start + page_size])

    items = [
        item('i1', 1, 'step', 'running', model=dict(provider='example', id=activity.model)),
        item('i2', 2, 'reasoning', 'completed', text=activity.thought),
        item('i3', 3, 'tool', 'completed', callId='call-read', name='read_file',
             input={'path': activity.path}, executed=True,
             content=[{'type': 'text', 'text': activity.read}]),
        {key: large[key] for key in
         ('id', 'seq', 'kind', 'status', 'startedAt', 'updatedAt', 'callId', 'name')}
        | {'paged': {'bytes': len(raw), 'pages': pages}},
        item('i5', 5, 'text', 'streaming', text=activity.text),
    ]
    turn = dict(id=turn_id, seq=5, status='running', startedAt=started,
                updatedAt=started + 5000, items=items)
    return 200, dict(agent=dict(id=agent, role='captain', backend=backend, collected=True),
                     turns=[turn], cursor=dict(generation='fixture-activity', seq=5))


ENGINEER_STATES = ('omitted', 'healthy', 'canary', 'halted', 'deferred')


def engineer_status(state, fleet, now_ms):
    """The fleet's Engineer status (SUB-DOC-11 §5) for a capture state: a fictional version 1 document in the shape
    subspace-installer/lib/engineer_status_publish.py builds, or None for 'omitted', an older gateway that sends no
    field. Fictional commits, fleets and decision identifiers only. Timestamps follow the fixture clock."""
    if state == 'omitted':
        return None
    at = now_ms // 1000
    running, proposed, gateway = 'a1' * 20, 'b2' * 20, 'c3' * 20
    components = {'subspace-api': dict(running=running, desired=running, proposed=None, drift='none'),
                  'stargate': dict(running=gateway, desired=gateway, proposed=None, drift='none')}
    document = dict(version=1, at=at, error=None, fleet=fleet, components=components,
                    health=dict(state='ok', at=at - 60, ok=True, failing=[]), activeRun=None,
                    lastRun=dict(id=3, key='d4' * 32, state='verified', failure=None, at=at - 3600), recent=[],
                    releaseHolds=[], window=dict(open=True, next=None), paused=None, pendingDecisions=[],
                    rollout=None, nextUpdate=None, reports=dict(queued=0, uncertain=0), redacted=0, truncated=False)
    if state == 'healthy':
        return document
    components['subspace-api']['proposed'] = proposed
    rollout = dict(key='e5' * 32, state='canary-deploy', wave=0, role='coordinator',
                   targets=[dict(target=fleet, state='deploying'), dict(target='fleet-b', state='pending')])
    document.update(rollout=rollout, nextUpdate=dict(plan='plan-7', state='ready'))
    if state == 'canary':
        document.update(health=dict(state='unknown', at=None, ok=None, failing=[]),
                        activeRun=dict(id=4, key='f6' * 32, state='applying', since=at - 120))
    elif state == 'halted':
        components['subspace-api']['drift'] = 'drift'
        rollout.update(state='halted', targets=[dict(target=fleet, state='failed'), dict(target='fleet-b', state='pending')])
        document.update(health=dict(state='failing', at=at - 30, ok=False, failing=['subspace-api']),
                        lastRun=dict(id=4, key='f6' * 32, state='failed', failure='health', at=at - 60), nextUpdate=None)
    elif state == 'deferred':
        rollout.update(state='deferred', wave=1, role='member', targets=[dict(target=fleet, state='pending')])
        document.update(paused=dict(by='control', until=None), pendingDecisions=['D-00042-FIX'])
    return document


class Fleet:
    """One story's fleet, and a small simulation that keeps aurora working."""

    def __init__(self, now=None, seed=7, crew_detail_mode='full', overview_stale=False, engineer='omitted', story=AURORA):
        if engineer not in ENGINEER_STATES:
            raise ValueError(f'engineer must be one of {", ".join(ENGINEER_STATES)}')
        self.story = story
        self.engineer = engineer
        self.overview_stale = overview_stale
        now = int(now if now is not None else time.time() * 1000)
        self.clock = Clock(now)
        self.activity_started = now - 60_000
        self.random = random.Random(seed)
        self.pr_number = 420
        self.crew_detail_mode = crew_detail_mode
        c = self.clock
        self.name = story.name
        self.host = dict(hostname=story.hostname, platform='linux', arch='x64',
                         uptimeSec=23 * 86400 + 7 * 3600 + 41 * 60,
                         cpu=dict(cores=16, usage=0.47, load=[6.12, 5.48, 4.91]),
                         memory=dict(totalBytes=64 * GiB, availableBytes=round(23.6 * GiB)),
                         disks=[dict(path='/', totalBytes=256 * GiB, freeBytes=round(141.2 * GiB)),
                                dict(path='data', totalBytes=1024 * GiB, freeBytes=round(587.4 * GiB))],
                         sampledAt=now)
        self.gateway = dict(version='0.43.0', opencodeVersion='2.3.2', bunVersion='1.4.4',
                            startedAt=c.ago(3 * 24 * 60 + 5 * 60 + 12), features=gateway_features())
        admiral_id, admiral_name, backend, model = story.admiral
        self.admiral = dict(id=admiral_id, name=admiral_name, role='rear_admiral', transport='irc',
                            backend=backend, model=model,
                            queue=queue_counts(2, 1, 57, 1), activity='running', since=c.ago(6),
                            requests=request_progress(c, 5120, [('completed', 38, 'done'), ('completed', 17, 'done'),
                                                                 ('reasoning', 1, 'running')]))
        self.ships = [derive_ship(build(c), now) for build in story.ships]
        for detail in self.ships:
            detail['detailUpdatedAt'] = now
        self.quill_read = False
        self.quill_update_at = None
        self.prepare_crew_capture()

    def prepare_crew_capture(self):
        lark_ship = self.ships[0]
        if self.crew_detail_mode == 'over-cap':
            for number in range(1, 17):
                lark_ship['crewMembers'].append(member(
                    f'deck-{number:02}', f'Deck {number:02}', 'Deck operations',
                    [context('navigation-console')]))
            derive_ship(lark_ship, self.now)
        elif self.crew_detail_mode == 'checkout-update':
            quill = self.quill_on_lark()
            quill['contexts'] = [context(
                'navigation-console', observed=True,
                current=running(self.clock, 'Check keyboard shortcuts', 'Checking', '', 18))]
            derive_member(quill)
        else:
            return
        lark_ship['crew']['partial'] = True

    def quill_on_lark(self):
        return next(who for who in self.ships[0]['crewMembers'] if who['id'] == QUILL_ROUTE[1])

    def quill_checkout(self, newer):
        branch, head, summary, phase, minutes = (
            ('new-soundings', '79c35aa', 'Verify the new soundings', 'Reviewing', 1) if newer else
            ('old-soundings', '804acbe', 'Chart the old soundings', 'Implementing', 12))
        pr = None if newer else pull(NAVIGATION, 41, summary, 'open', 'passing')
        return context('maps', observed=True, known=True,
                       current=running(self.clock, summary, phase, '', minutes),
                       git_state=git(self.clock, branch, head, 1, 0, 1, NAVIGATION), pr=pr)

    def quill_checkout_reply(self, head):
        # A HEAD probe must not consume the single successful GET.
        if self.quill_read:
            return dict(ship='wrong-ship', member=copy.deepcopy(self.quill_on_lark()))
        if not head:
            self.quill_read = True
            self.quill_update_at = self.now + QUILL_CHECKOUT_DELAY_MS
        quill = copy.deepcopy(self.quill_on_lark())
        quill['contexts'].append(self.quill_checkout(newer=False))
        derive_member(quill)
        return dict(ship=QUILL_ROUTE[0], member=quill, taskText='full')

    def reveal_quill_checkout(self):
        if self.quill_update_at is None or self.now < self.quill_update_at:
            return []
        self.quill_update_at = None
        quill = self.quill_on_lark()
        quill['contexts'].append(self.quill_checkout(newer=True))
        return self.changed(self.ships[0], quill)

    @property
    def now(self):
        return self.clock.now

    def set_now(self, now):
        self.clock.now = int(now)

    def overview(self):
        idle = [(entry['idleSince'], detail['id'], entry['id']) for detail in self.ships
                for entry in detail['crewMembers'] if entry['activity'] == 'idle' and entry['idleSince']]
        longest = min(idle) if idle else None
        summaries = [{key: value for key, value in detail.items() if key not in ('crewMembers', 'detailUpdatedAt')}
                     for detail in self.ships]
        overview = dict(apiVersion=1, generatedAt=self.now, name=self.name, host=self.host,
                        gateway=self.gateway, admiral=self.admiral, ships=summaries,
                        longestIdle=dict(ship=longest[1], member=longest[2], since=longest[0]) if longest else None)
        if self.overview_stale:
            overview['overviewStale'] = True
        if self.engineer != 'omitted':
            overview['engineer'] = engineer_status(self.engineer, self.name, self.now)
        return copy.deepcopy(overview)

    def ship(self, ship_id):
        detail = next((entry for entry in self.ships if entry['id'] == ship_id), None)
        if detail is None:
            return None
        detail = copy.deepcopy(detail)
        detail.pop('detailUpdatedAt', None)
        return detail

    def crew(self, ship_id, member_id):
        if self.crew_detail_mode == 'not-found':
            return None
        detail = self.ship(ship_id)
        found = next((entry for entry in detail['crewMembers'] if entry['id'] == member_id), None) if detail else None
        if not found:
            return None
        reply = dict(ship=ship_id, member=found)
        if self.crew_detail_mode == 'old-200':
            return reply
        if member_id == 'quill':
            current = found['contexts'][0]['current']
            if current and current['progress'] == QUILL_PREVIEW:
                current['progress'] = QUILL_PROGRESS
        return dict(reply, taskText='full')

    def snapshot(self):
        return dict(fleet=self.overview(), ships={entry['id']: self.ship(entry['id']) for entry in self.ships},
                    crew={entry['id']: {who['id']: self.crew(entry['id'], who['id']) for who in entry['crewMembers']}
                          for entry in self.ships})

    def initial(self):
        return [('fleet', self.overview())] + [ship_event(detail, self.story.checkouts) for detail in self.ships]

    def host_sample(self):
        cpu = self.host['cpu']
        cpu['usage'] = round(min(0.92, max(0.18, cpu['usage'] + (self.random.random() - 0.5) * 0.1)), 3)
        cpu['load'] = [round(max(0.5, value + (self.random.random() - 0.5) * 0.6), 2) for value in cpu['load']]
        memory = self.host['memory']
        memory['availableBytes'] = round(min(40 * GiB, max(12 * GiB, memory['availableBytes'] + (self.random.random() - 0.5) * GiB)))
        self.host['uptimeSec'] += HOST_INTERVAL
        self.host['sampledAt'] = self.now
        return [('host', copy.deepcopy(self.host))] + [
            ('ship-sampled', dict(id=detail['id'], detailUpdatedAt=self.now)) for detail in self.ships]

    def tick(self):
        """One change, as the events Stargate would send for it."""
        working = [(detail, who) for detail in self.ships for who in detail['crewMembers']
                   if who['activity'] == 'running']
        waiting_crew = [(detail, who) for detail in self.ships for who in detail['crewMembers']
                        if who['activity'] == 'queued']
        if waiting_crew and len(working) < 9:
            return self.start(*self.random.choice(waiting_crew))
        if not working:
            return []
        return self.advance(*self.random.choice(working))

    PHASES = ('Implementing', 'Running tests', 'Reviewing diff', 'Opening PR')
    PROGRESS = {'Implementing': 'Writing the change and its focused tests.',
                'Running tests': 'Focused tests running. Lint is clean.',
                'Reviewing diff': 'Reviewing the diff before opening a pull request.',
                'Opening PR': 'Pushing the branch and opening a draft pull request.'}

    def activity(self, detail, who, kind, text, **extra):
        return ('activity', dict(ship=detail['id'], member=who['id'] if who else None, kind=kind,
                                 text=text[:200], at=self.now, **extra))

    def changed(self, detail, who):
        derive_member(who)
        derive_ship(detail, self.now)
        detail['detailUpdatedAt'] = self.now
        return [ship_event(detail, self.story.checkouts), ('fleet', self.overview())]

    def start(self, detail, who):
        row = next(row for row in who['contexts'] if row['queued'])
        nxt = row['queued'].pop(0)
        row['queuedCount'] = len(row['queued'])
        branch = 'feat/' + re.sub(r'[^a-z0-9]+', '-', nxt['summary'].lower()).strip('-')[:36]
        row['current'] = dict(nxt, status='running', phase='Implementing', progress=self.PROGRESS['Implementing'],
                              startedAt=self.now, updatedAt=self.now)
        row['observed'] = True
        row['git'] = dict(row['git'] or {}, branch=branch, head=f'{self.random.getrandbits(28):07x}', base='origin/main',
                          ahead=0, behind=0, changedFiles=1, repository=row['git']['repository'] if row['git'] else detail['repository'],
                          checkedAt=self.now)
        row['pullRequest'] = None
        row['pullRequestKnown'] = True
        return [self.activity(detail, who, 'dispatch', f'{who["name"]} started “{nxt["summary"]}”', branch=branch)] + self.changed(detail, who)

    def advance(self, detail, who):
        row = next(row for row in who['contexts'] if row['current'] and row['current']['status'] == 'running')
        current = row['current']
        index = self.PHASES.index(current['phase']) if current['phase'] in self.PHASES else 0
        if index == len(self.PHASES) - 1:
            return self.complete(detail, who, row)
        phase = self.PHASES[index + 1]
        row['current'] = dict(current, phase=phase, progress=self.PROGRESS[phase], updatedAt=self.now)
        events = []
        if row['git']:
            row['git'] = dict(row['git'], ahead=(row['git']['ahead'] or 0) + 1, checkedAt=self.now,
                              changedFiles=0 if phase == 'Opening PR' else (row['git']['changedFiles'] or 0) + 1)
        if phase == 'Opening PR' and not row['pullRequest'] and row['git'] and row['git']['branch'] != 'main':
            self.pr_number += 1
            row['pullRequest'] = pull(row['git']['repository'], self.pr_number, current['summary'], 'draft', 'running')
            row['pullRequestKnown'] = True
            events.append(self.activity(detail, who, 'git', f'{who["name"]} opened draft pull request #{self.pr_number}',
                                        branch=row['git']['branch']))
        else:
            events.append(self.activity(detail, who, 'phase', f'{who["name"]} · {phase}',
                                        **({'branch': row['git']['branch']} if row['git'] else {})))
        return events + self.changed(detail, who)

    def complete(self, detail, who, row):
        finished = dict(row['current'], status='completed', phase='Done', updatedAt=self.now, finishedAt=self.now)
        row['current'] = None
        row['recent'] = [finished] + row['recent'][:7]
        row['recentCount'] += 1
        if row['pullRequest']:
            row['pullRequest'] = dict(row['pullRequest'], state='open', checks='passing')
        detail['captain']['queue']['done'] += 1
        events = [self.activity(detail, who, 'outcome', f'{who["name"]} completed “{finished["summary"]}”',
                                status='completed')] + self.changed(detail, who)
        return events + self.refill()

    def refill(self):
        """Queues pool work for an idle crew member while little is queued."""
        queued = sum(row['queuedCount'] for detail in self.ships for who in detail['crewMembers'] for row in who['contexts'])
        idle = [(detail, who) for detail in self.ships for who in detail['crewMembers'] if who['activity'] == 'idle']
        if queued >= 4 or not idle:
            return []
        detail, who = self.random.choice(idle)
        summary = self.random.choice(POOL)
        row = who['contexts'][0]
        row['queued'].append(task(self.clock, 'queued', summary, 'Waiting for a worker slot', created=self.now))
        row['queuedCount'] = len(row['queued'])
        return [self.activity(detail, who, 'queued', f'{detail["captain"]["name"]} queued “{summary}” for {who["name"]}')] + self.changed(detail, who)


def auth_fingerprint(header):
    """`none`, or the first 12 hex digits of the SHA-256 of an Authorization header."""
    return hashlib.sha256(header.encode()).hexdigest()[:12] if header else 'none'


def printable(text):
    """`text` for one log line: every non-printable character and backslash escaped."""
    return ''.join(ch if ch.isprintable() and ch != '\\' else ch.encode('unicode_escape').decode('ascii')
                   for ch in text)


def target_path(target):
    """The path of request target `target`, or None when it cannot be parsed."""
    try:
        return urlsplit(target or '').path
    except ValueError:
        return None


def frame(kind, data):
    return f'event: {kind}\ndata: {json.dumps(data, separators=(",", ":"))}\n\n'.encode()


class Handler(BaseHTTPRequestHandler):
    server_version = 'StargateFixture/1'
    protocol_version = 'HTTP/1.1'

    def log_message(self, *_):
        pass

    def log_request(self, code='-', size='-'):
        # The standard library logs an error it sends before the request
        # line is read (a malformed request), when there are no headers,
        # path or method yet: those log as `-` and `auth=none`.
        if self.server.log_requests:
            headers = getattr(self, 'headers', None)
            auth = auth_fingerprint(headers.get('Authorization', '') if headers else '')
            method = printable(getattr(self, 'command', None) or '-')
            path = printable(target_path(getattr(self, 'path', '')) or '-')
            print(f'request {method} {path} {code} auth={auth}', flush=True)

    def allowed_origin(self):
        origin = self.headers.get('Origin', '')
        return origin if any(pattern.fullmatch(origin) for pattern in ORIGINS) else None

    def cors(self):
        origin = self.allowed_origin()
        if origin:
            self.send_header('Access-Control-Allow-Origin', origin)
        self.send_header('Vary', 'Origin')

    def authorised(self):
        given = self.headers.get('Authorization', '')
        return hmac.compare_digest(given.encode(), f'Bearer {self.server.token}'.encode())

    def reply(self, status, value, head=False, *, retry_after=None):
        body = json.dumps(value).encode() if value is not None else b''
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Connection', 'close')
        if retry_after is not None:
            self.send_header('Retry-After', str(retry_after))
        self.cors()
        self.end_headers()
        if not head:
            self.wfile.write(body)
        self.close_connection = True

    def do_OPTIONS(self):
        origin = self.allowed_origin()
        self.send_response(204 if origin else 403)
        if origin:
            self.send_header('Access-Control-Allow-Methods', 'GET, HEAD')
            self.send_header('Access-Control-Allow-Headers', 'Authorization, Last-Event-ID')
            self.send_header('Access-Control-Max-Age', '600')
        self.cors()
        self.send_header('Content-Length', '0')
        self.send_header('Connection', 'close')
        self.end_headers()
        self.close_connection = True

    def do_HEAD(self):
        self.do_GET(head=True)

    def do_GET(self, head=False):
        path = target_path(self.path)
        if path is None:
            return self.reply(400, dict(error='Malformed request target.'), head)
        if not self.authorised():
            return self.reply(401, dict(error='A valid bearer token is required.'), head)
        parts = [unquote(part) for part in path.split('/') if part]
        if parts[:2] != ['api', 'v1']:
            return self.reply(404, dict(error='Not found.'), head)
        route = parts[2:]
        fleet = self.server.fleet
        quill = route == ['ships', QUILL_ROUTE[0], 'crew', QUILL_ROUTE[1]]
        if quill and fleet.crew_detail_mode == 'over-cap':
            return self.over_cap_crew_reply(head)
        with self.server.lock:
            fleet.set_now(time.time() * 1000)
            if route == ['fleet']:
                return self.reply(200, fleet.overview(), head)
            if len(route) == 3 and route[0] == 'agents' and route[2] == 'activity':
                ship = fleet.ship(route[1])
                if ship is None:
                    return self.reply(404, dict(error='Unknown captain.'), head)
                query = parse_qs(urlsplit(self.path).query, keep_blank_values=True)
                status, value = officer_activity(route[1], ship['captain']['backend'], fleet.activity_started, query,
                                                 fleet.story.activity)
                return self.reply(status, value, head)
            if len(route) == 2 and route[0] == 'ships':
                value = fleet.ship(route[1])
                return self.reply(200 if value else 404, value or dict(error='Unknown ship.'), head)
            if len(route) == 4 and route[0] == 'ships' and route[2] == 'crew':
                if quill and fleet.crew_detail_mode == 'checkout-update':
                    value = fleet.quill_checkout_reply(head)
                else:
                    value = fleet.crew(route[1], route[3])
                return self.reply(200 if value else 404, value or dict(error='Unknown crew member.'), head)
            if (len(route) >= 5 and route[0] == 'ships' and route[2] == 'crew'
                    and route[4:] in (['diff'], ['diff', 'file'])):
                file_route = len(route) == 6
                query = urlsplit(self.path).query
                status, value = crew_diff(fleet, route[1], route[3], file_route, query)
                if status == 200 and file_route and self.server.refuse_diff_pages and 'page' in parse_qs(query):
                    return self.reply(503, None, head, retry_after=30)
                return self.reply(status, value, head)
        if route == ['events'] and not head and self.server.refuse_events:
            # Stargate serves at most eight streams and answers 503 beyond.
            return self.reply(503, dict(error='Too many event streams.'), retry_after=5)
        if route == ['events'] and not head:
            return self.stream()
        return self.reply(404, dict(error='Not found.'), head)

    def over_cap_crew_reply(self, head):
        # Pad the JSON in bounded chunks; the client can stop at its size cap
        # without blocking the event stream or other reads under the fleet lock.
        start = json.dumps(dict(ship=QUILL_ROUTE[0], member=dict(id=QUILL_ROUTE[1]))).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', str(QUILL_OVERSIZE))
        self.send_header('Connection', 'close')
        self.cors()
        self.end_headers()
        self.close_connection = True
        if not head:
            block = b' ' * (64 << 10)
            try:
                self.wfile.write(start)
                for offset in range(len(start), QUILL_OVERSIZE, len(block)):
                    self.wfile.write(block[:QUILL_OVERSIZE - offset])
            except (BrokenPipeError, ConnectionResetError):
                pass  # The reader stopped at its cap.

    def stream(self):
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Connection', 'close')
        self.cors()
        self.end_headers()
        self.close_connection = True
        inbox = self.server.subscribe()
        try:
            with self.server.lock:
                self.server.fleet.set_now(time.time() * 1000)
                first = b''.join(frame(kind, data) for kind, data in self.server.fleet.initial())
            self.wfile.write(first)
            self.wfile.flush()
            while not self.server.closing.is_set():
                try:
                    chunk = inbox.get(timeout=0.5)
                except queue.Empty:
                    continue
                self.wfile.write(chunk)
                self.wfile.flush()
        except OSError:
            pass
        finally:
            self.server.unsubscribe(inbox)


class FleetServer(ThreadingHTTPServer):
    daemon_threads = True
    # socketserver's default listen queue of 5 overflows when a client's
    # burst arrives while the accept loop is behind, and macOS resets each
    # connection past it. Hold a burst instead (capped at somaxconn).
    request_queue_size = 128

    def __init__(self, port, token, tick=None, now=None, refuse_events=False, log_requests=False,
                 crew_detail_mode='full', *, refuse_diff_pages=False, overview_stale=False, engineer='omitted',
                 story=AURORA):
        if not token:
            raise ValueError('A non-empty fixture token is required.')
        self.token = token
        self.log_requests = log_requests
        self.fleet = Fleet(now, crew_detail_mode=crew_detail_mode, overview_stale=overview_stale, engineer=engineer,
                           story=story)
        self.lock = threading.RLock()
        self.subscribers = set()
        self.closing = threading.Event()
        self.tick = story.tick if tick is None else tick
        self.refuse_events = refuse_events
        self.refuse_diff_pages = refuse_diff_pages
        super().__init__(('127.0.0.1', port), Handler)
        self.origin = f'http://127.0.0.1:{self.server_address[1]}'
        threading.Thread(target=self.simulate, daemon=True).start()

    def subscribe(self):
        inbox = queue.Queue()
        with self.lock:
            self.subscribers.add(inbox)
        return inbox

    def unsubscribe(self, inbox):
        with self.lock:
            self.subscribers.discard(inbox)

    def publish(self, events):
        chunk = b''.join(frame(kind, data) for kind, data in events)
        if not chunk:
            return
        with self.lock:
            for inbox in self.subscribers:
                inbox.put(chunk)

    def simulate(self):
        started = time.monotonic()
        next_tick, next_host, next_beat = self.tick, HOST_INTERVAL, HEARTBEAT_INTERVAL
        while not self.closing.wait(0.25):
            elapsed = time.monotonic() - started
            events = []
            with self.lock:
                self.fleet.set_now(time.time() * 1000)
                events += self.fleet.reveal_quill_checkout()
                if self.tick > 0 and elapsed >= next_tick:
                    next_tick += self.tick
                    events += self.fleet.tick()
                if elapsed >= next_host:
                    next_host += HOST_INTERVAL
                    events += self.fleet.host_sample()
                if elapsed >= next_beat:
                    next_beat += HEARTBEAT_INTERVAL
                    events.append(('heartbeat', dict(at=self.fleet.now)))
            self.publish(events)

    def shutdown(self):
        self.closing.set()
        super().shutdown()


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--port', type=int, default=18484)
    parser.add_argument('--token', default='fixture-fleet', help='The fictional bearer token every request needs.')
    parser.add_argument('--sample-data', action='store_true',
                        help="Serve the web app's sample data: the Example fleet of subspace-web/src/mocks.")
    parser.add_argument('--tick', type=float, metavar='SECONDS',
                        help='Seconds between simulated crew changes; 0 keeps the fleet still. The default is 5.')
    parser.add_argument('--stale-overview', action='store_true',
                        help='Mark the overview as a previous sample kept after a failed read.')
    parser.add_argument('--refuse-events', action='store_true',
                        help='Answer the event stream with 503, as Stargate does with eight streams open.')
    parser.add_argument('--crew-detail-mode', choices=('full', 'old-200', 'not-found', 'over-cap', 'checkout-update'),
                        default='full', help='Serve confirmed detail, a legacy reply without the marker, a missing '
                        'route, a 20-member partial roster and oversized Quill reply, or a scripted checkout update.')
    parser.add_argument('--refuse-diff-pages', action='store_true',
                        help='Answer valid crew file continuations with 503 and Retry-After: 30.')
    parser.add_argument('--engineer', choices=ENGINEER_STATES, default='omitted',
                        help="The fleet's fictional Engineer status: left out, as an older gateway does (the "
                        'default), or healthy, a running canary, a halted canary or a deferred rollout.')
    parser.add_argument('--log-requests', action='store_true',
                        help="Print each request's method, path, status and Authorization fingerprint.")
    parser.add_argument('--snapshot', action='store_true',
                        help='Print the fleet, every ship and every crew member as one JSON document and exit.')
    options = parser.parse_args()
    story = EXAMPLE if options.sample_data else AURORA
    scripted = {'--tick': options.tick, '--engineer': options.engineer != 'omitted',
                '--crew-detail-mode': options.crew_detail_mode in ('over-cap', 'checkout-update')}
    if story is not AURORA and any(scripted.values()):
        given = ', '.join(option for option, value in scripted.items() if value)
        parser.error(f'These belong to the aurora fleet, not to --sample-data: {given}')
    if options.snapshot:
        print(json.dumps(Fleet(crew_detail_mode=options.crew_detail_mode, overview_stale=options.stale_overview,
                               engineer=options.engineer, story=story).snapshot(), indent=2))
        return
    server = FleetServer(options.port, options.token, options.tick, refuse_events=options.refuse_events,
                         log_requests=options.log_requests, crew_detail_mode=options.crew_detail_mode,
                         refuse_diff_pages=options.refuse_diff_pages, overview_stale=options.stale_overview,
                         engineer=options.engineer, story=story)
    try:
        print(f'Stargate Fleet API fixture on {server.origin}', flush=True)
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == '__main__':
    main()
