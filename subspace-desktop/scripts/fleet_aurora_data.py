"""The fictional `aurora` fleet, which the Stargate Fleet API fixture serves by default.

It belongs to the repository's demo world: the Fallow Reach rehearsal and its
NAV, MAP, WARP and RELAY issues.
"""

import struct
import zlib

from fleet_story import (Activity, Story, binary_change, captain, checkout, context, done, git, member, pull,
                         queue_counts, request_progress, running, ship, task, text_change, waiting)

# The GitHub fixture's repositories (scripts/github_test_server.py), whose
# pull requests these numbers match where it has them.
NAVIGATION = 'acme/web'
ATLAS = 'acme/design-system'
RELAY = 'acme/api'
REHEARSAL = 'acme/api'


def chart_png(background, accent):
    """A fictional chart tile with a grid and a highlighted survey corridor."""
    def chunk(kind, data):
        return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data))

    width, height = 160, 96
    pixels = b''.join(b'\0' + b''.join(
        accent if abs(y - (80 - x // 3)) < 4 else b'\x43\x51\x66' if x % 16 == 0 or y % 16 == 0 else background
        for x in range(width)) for y in range(height))
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', width, height, 8, 2, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress(pixels)) + chunk(b'IEND', b''))


COMMITTED_DIFF = (
    text_change('src/chart/tiles.ts', 'modified', 3, 1,
                '@@ -18,3 +18,4 @@\n export function tileKey(tile: Tile) {\n'
                '-  return tile.id;\n+  return `${tile.sector}:${tile.id}`;\n }\n+\n',
                '@@ -42 +43,2 @@\n export const TILE_SIZE = 256;\n+export const MAX_VISIBLE_TILES = 48;\n'),
    text_change('src/chart/viewport.ts', 'modified', 1, 1,
                '@@ -7 +7 @@\n-export const MIN_ZOOM = 2;\n+export const MIN_ZOOM = 1;\n'),
)
WORKING_DIFF = (
    text_change('docs/chart notes.md', 'added', 2, 0,
                '@@ -0,0 +1,2 @@\n+# Survey chart\n+Keep the next waypoint visible while panning.\n'),
    binary_change('fixtures/chart-tile.png', 'modified', chart_png(b'\x12\x21\x36', b'\xea\xb3\x69'),
                  chart_png(b'\x15\x2d\x3e', b'\x71\xe3\xda')),
    binary_change('fixtures/legacy-tile.bin', 'removed', b'CHART\x00\x01\xff' + bytes(range(184))),
    text_change('src/chart/waypoints.ts', 'added', 1, 0,
                '@@ -0,0 +1 @@\n+\texport const corridor = "' + 'AuroraFallowReachWaypoint' * 24 + '";\r\n'),
)

QUILL_PROGRESS = (
    'Focus order follows the navigation checklist; wiring the marker shortcut into the burn summary. '
    'The chart and the summary now share the same selected marker, so returning to the chart restores '
    'focus to the same place. I checked the route at full size and at the smallest supported window width. '
    'At the narrow width, the summary still announces the manoeuvre and the time to the burn in that order. '
    'The next check is to tab through the sequence with a screen reader and verify that the marker has the '
    'same name before and after the route refreshes. Then I will record the keyboard walk-through for review.'
)
QUILL_PREVIEW = QUILL_PROGRESS[-400:]


def lark(c):
    return ship('aurora-lark', 'Lark', captain(c, 'aurora-lark', 'aurora-lark', 'irc', 'opencode',
                queue_counts(0, 0, 128, 2), 34, request_progress(c, 3811, [('completed', 41, 'done'), ('tool', 2, 'running')])),
                NAVIGATION, [
        member('wren', 'Wren', 'Chart rendering', [context(
            'navigation-console', observed=True,
            current=running(c, '## Cancel tile decodes that leave the viewport (NAV-7)\n\n'
                            '**Verify** the decode queue before the pilot run.\n\n'
                            '- Pan the chart past the seam.\n'
                            '- Check the `viewport-epoch` counter.\n'
                            '- Keep the pilot laptop on the stable build.\n\n'
                            'Record the fixture results in the navigation handover and confirm that the next '
                            'chart refresh uses the same measurement window and sample data.', 'Running tests',
                            'Decode jobs carry the viewport epoch now. 38 of 41 chart tests pass; the seam-crossing cases are still running.', 34),
            queued=[waiting(c, 'Capture a cold-cache pan trace for NAV-1', 12)],
            recent=[done(c, 'Capture a chart-pan baseline on the pilot laptop (NAV-6)', 205, 46),
                    done(c, 'Size the decode pool to the visible tiles', 470, 63),
                    done(c, 'Flaky seam-crossing snapshot', 790, 9, 'abandoned')],
            recent_count=14,
            git_state=git(c, 'perf/nav-7-cancel-offscreen-decodes', 'b41e7d2', 5, 0, 2, NAVIGATION),
            pr=pull(NAVIGATION, 492, 'Cancel tile decodes that leave the viewport (NAV-7)', 'open', 'running'))],
            subagents=[dict(id='ses-wren-1', title='test-runner · chart-tiles', updatedAt=c.ago(1)),
                       dict(id='ses-wren-2', title='explore · decode pool', updatedAt=c.ago(6))]),
        member('quill', 'Quill', 'Accessibility', [context(
            'navigation-console', observed=True,
            current=running(c, 'Tab from a chart marker to the burn summary (NAV-11)', 'Implementing',
                            QUILL_PREVIEW, 18),
            recent=[done(c, 'Screen-reader labels for chart markers', 300, 38)],
            git_state=git(c, 'feat/nav-11-marker-focus-order', '7c90a1e', 2, 1, 4, NAVIGATION), known=True)],
            model='claude-sonnet-5-5'),
        member('juniper', 'Juniper', 'Route preview', [context(
            'navigation-console',
            queued=[waiting(c, 'Course correction preview ignores relay drift (NAV-2)', 9),
                    waiting(c, 'Label unconfirmed burns in the route preview (NAV-8)', 7)],
            recent=[done(c, 'Route preview snapshot tests', 95, 21)],
            git_state=git(c, 'main', 'e19c4f0', 0, 0, 0, NAVIGATION))]),
        member('talon', 'Talon', 'Telemetry uplink', [context(
            'navigation-console',
            recent=[done(c, 'Document the telemetry frame format (NAV-4)', 222, 31),
                    done(c, 'Parse the frame header in one pass', 640, 27)],
            git_state=git(c, 'main', 'e19c4f0', 0, 0, 0, NAVIGATION))]),
    ], peers=True)


def ouzel(c):
    return ship('aurora-ouzel', 'Ouzel', captain(c, 'aurora-ouzel', 'aurora-ouzel', 'irc', 'opencode',
                queue_counts(0, 0, 96, 1), 52, request_progress(c, 2207, [('completed', 64, 'done'), ('reasoning', 1, 'running')])),
                RELAY, [
        member('marlow', 'Marlow', 'Relay protocol', [context(
            'relay-handover', observed=True,
            current=running(c, 'Recover queued frames after a relay swap (RELAY-1)', 'Reviewing diff',
                            'Unresolved acknowledgements now cross the handover; checking that confirmed frames are never replayed.', 52),
            recent=[done(c, 'Add sequence counters to the handover dashboard (RELAY-2)', 260, 41)],
            git_state=git(c, 'fix/relay-1-recover-queued-frames', '3fa06b9', 7, 0, 0, RELAY),
            pr=pull(RELAY, 1188, 'Carry unresolved acknowledgements across a relay swap (RELAY-1)', 'draft', 'passing'))],
            model='claude-opus-5-5',
            subagents=[dict(id='ses-marlow-1', title='review · sequence filter', updatedAt=c.ago(2))]),
        member('pike', 'Pike', 'Simulator scenarios', [context(
            'relay-handover',
            current=task(c, 'uncertain', 'Replay a duplicate acknowledgement in the simulator (RELAY-3)', 'No confirmed outcome',
                         'The worker stopped reporting during the late-ack replay. Stored state does not prove the run is live.',
                         created=c.ago(49), started=c.ago(47)),
            recent=[done(c, 'Replay edge-case sequence gaps during rollout (RELAY-12)', 410, 55)],
            git_state=git(c, 'test/relay-3-duplicate-ack-replay', '0d5a2c8', 3, 2, 1, RELAY),
            pr=pull(RELAY, 1187, 'Simulator: duplicate acknowledgement replay (RELAY-3)', 'open', 'failing'))]),
        member('ines', 'Ines', 'Atlas overlays', [
            context('sector-atlas', observed=True,
                    current=running(c, 'Show the survey corridor at every zoom level (MAP-1)', 'Implementing',
                                    'Corridor geometry is pinned across the three zoom bands; label thinning comes next.', 26),
                    queued=[waiting(c, 'Pick atlas label density by zoom band (MAP-2)', 15)],
                    recent=[done(c, 'Record the high-contrast map palette (MAP-3)', 180, 24)],
                    git_state=git(c, 'feat/map-1-corridor-zoom-bands', '5e2b8f4', 4, 0, 6, ATLAS), known=True),
            context('relay-handover', recent=[done(c, 'Relay status colours on the atlas', 1500, 18)],
                    git_state=git(c, 'main', '9a41c03', 0, 3, 0, RELAY)),
        ], model='claude-sonnet-5-5', subagents=[dict(id='ses-ines-1', title='explore · zoom bands', updatedAt=c.ago(4))]),
        member('sable', 'Sable', 'Atlas data', [context(
            'sector-atlas', observed=True,
            current=running(c, 'Reject route manifests with mismatched atlas versions (MAP-9)', 'Opening PR',
                            'Pushing the branch and opening a draft pull request with the version check and its tests.', 41),
            recent=[done(c, 'Compare tile cache hit rates after warm-up (MAP-11)', 330, 29)],
            git_state=git(c, 'fix/map-9-atlas-version-check', 'c8d17e5', 3, 0, 0, ATLAS),
            pr=pull(ATLAS, 107, 'Reject route manifests with mismatched atlas versions (MAP-9)', 'draft', 'running'))]),
    ], peers=True)


def vireo(c):
    return ship('aurora-vireo', 'Vireo', captain(c, 'aurora-vireo', 'aurora-vireo', 'irc', 'pi-durable',
                queue_counts(0, 0, 41), 22, request_progress(c, 915, [('model', 3, 'running')])), REHEARSAL, [
        member('kestrel', 'Kestrel', 'Rehearsal scripts', [context(
            'fallow-reach-rehearsal', observed=True,
            current=running(c, 'Rehearse the 25% relay handover on the Fallow Reach route', 'Running tests',
                            'relay rehearse --traffic 25 --scenario late-ack: two of three passes done, no lost frames so far.', 22),
            recent=[done(c, 'Script the cold-cache chart pan for the rehearsal', 150, 17)],
            git_state=git(c, 'chore/fallow-reach-25-percent-rehearsal', '61f3b0a', 1, 0, 3, REHEARSAL))],
            backend='pi-durable'),
        member('moss', 'Moss', 'Replay data', [context(
            'fallow-reach-rehearsal', observed=True,
            current=running(c, 'Pack the Fallow Reach replay bundle for the rehearsal', 'Implementing',
                            'Packing the route, its sector pack and the replay trace into one bundle.', 11),
            queued=[waiting(c, 'Replay the WARP-7 sample-range paging against the Fallow Reach run', 4)],
            recent=[done(c, 'Trim the replay trace to the survey corridor', 120, 22)],
            git_state=git(c, 'chore/fallow-reach-replay-bundle', 'a07c6d1', 2, 0, 5, REHEARSAL), known=True)],
            backend='pi-durable', model='claude-sonnet-5-5'),
        member('fern', 'Fern', 'Runbooks', [context(
            'fallow-reach-rehearsal',
            recent=[done(c, 'Publish the pilot handover runbook (RELAY-5)', 47, 33)],
            git_state=git(c, 'main', 'd2b9e71', 0, 0, 0, REHEARSAL))], backend='pi-durable'),
        member('basil', 'Basil', 'Operator checklists', [context(
            'fallow-reach-rehearsal',
            recent=[done(c, 'Checklist for the relay stand-down brief', 372, 44),
                    done(c, 'Checklist for the pre-burn crew brief', 1210, 25)],
            git_state=git(c, 'main', 'd2b9e71', 0, 0, 0, REHEARSAL))], backend='pi-durable'),
    ])


def castor(c):
    return ship('aurora-castor', 'Castor', captain(c, 'aurora-castor', 'aurora-castor', 'slack', 'opencode',
                queue_counts(0, 0, 73, 3), 63), NAVIGATION, [
        member('rook', 'Rook', 'Performance traces', [context(
            'navigation-console', observed=True,
            current=running(c, 'Render star chart tiles off the UI thread (NAV-1)', 'Running tests',
                            'Worker pool lands decodes off the UI thread; warm pans hold at 41 ms, the cold pass is being re-run.', 63),
            recent=[done(c, 'Input-latency trace for the pilot review', 280, 36)],
            git_state=git(c, 'perf/nav-1-tile-worker-pool', '8be4d39', 9, 3, 0, NAVIGATION),
            pr=pull(NAVIGATION, 491, 'Decode star chart tiles in a worker pool (NAV-1)', 'open', 'passing'))],
            model='claude-opus-5-5', subagents=[dict(id='ses-rook-1', title='test-runner · pan traces', updatedAt=c.ago(1))]),
        member('hazel', 'Hazel', 'Status panel design', [context(
            'relay-handover', observed=True,
            current=running(c, 'Show when the backup relay last responded (RELAY-6)', 'Implementing',
                            'Using the last valid acknowledgement in the status panel; empty and stale states drafted.', 14),
            recent=[done(c, 'Status panel tokens for relay states', 410, 30)],
            git_state=git(c, 'feat/relay-6-backup-relay-last-ack', 'f4c2a90', 1, 0, 5, RELAY), known=True)]),
        member('linnet', 'Linnet', 'Release and CI', [context(
            'navigation-console',
            recent=[done(c, 'Release navigation console 0.9.0', 72, 28),
                    done(c, 'Cache the chart fixtures in CI', 900, 19)],
            git_state=git(c, 'main', 'e19c4f0', 0, 0, 0, NAVIGATION))]),
        member('corvin', 'Corvin', 'Security review', [context('navigation-console', provisioned='pending')],
               model=None, since=c.ago(3)),
    ])


# Work the captains hand out when the queues run low, so a long-running
# fixture keeps a busy fleet.
POOL = (
    'Retry telemetry uploads with backoff (NAV-5)',
    'Add waypoint search to the console (NAV-3)',
    'Detect outdated sector packs at startup (MAP-4)',
    'Cache the last viewed sector (MAP-5)',
    'Cap the retry queue on slow relays (RELAY-4)',
    'Write an operator checklist for clean rollback (RELAY-10)',
)

CHART_ACTIVITY = Activity(
    'navigation-model', 'navigation', 'Navigation check passed.',
    'Check the chart fixture before changing how waypoints are drawn.', 'fixtures/chart.json',
    '12 waypoints loaded.', 'The chart fixture is loaded. I am checking its waypoint labels.')

AURORA = Story(
    name='aurora', hostname='aurora-vm-01', admiral=('aurora-admiral', 'aurora-admiral', 'claude', 'claude-opus-5-5'),
    ships=(lark, ouzel, vireo, castor),
    checkouts={('aurora-lark', 'wren'): checkout('navigation-console', COMMITTED_DIFF, WORKING_DIFF),
               ('aurora-lark', 'talon'): checkout('navigation-console')},
    activity=CHART_ACTIVITY, tick=5.0)
