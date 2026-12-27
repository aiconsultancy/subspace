"""The aurora fleet's conversation about Fallow Reach, which
`irc-history-fixture.py` plays unless another is asked for.
"""

# The aurora fleet's channels, as the Fleet API fixture names its ships: the
# Starbase, the command channel and one channel per ship (captain). Only the Lark
# ship's channel has a conversation.
CHANNEL = '#aurora-lark'
PREFIX = 'aurora-'
CAPTAIN = 'aurora-lark'
# The person who makes the requests in THREADS.
ASKER = 'mira'
SHIP_CHANNELS = {nick: f'#{nick}' for nick in ('aurora-lark', 'aurora-ouzel', 'aurora-vireo', 'aurora-castor')}
TOPICS = {
    '#aurora-starbase': 'Aurora Starbase: people, the rear admiral and every captain',
    '#aurora-command': 'Aurora command: the rear admiral and its captains',
    '#aurora-lark': 'Lark: navigation console, Fallow Reach pilot review on Thursday',
    '#aurora-ouzel': 'Ouzel: sector atlas and relay handover',
    '#aurora-vireo': 'Vireo: Fallow Reach rehearsal scripts and runbooks',
    '#aurora-castor': 'Castor: chart performance and relay status panel',
}
LINES = (
    ('mira', 'Morning, aurora-lark. The pilot review is on Thursday and NAV-1 is the release gate, so the cold-cache pan has to hold.'),
    ('aurora-lark', 'Wren has NAV-7 up for review: https://github.com/acme/web/pull/492 Decode jobs now carry the viewport epoch.'),
    ('tavi', 'The baseline from NAV-6 still stands: 41 ms warm, 87 ms on the first seam crossing.'),
    ('aurora-lark', 'Castor re-ran the cold pass on the pilot laptop with the worker pool from NAV-1. The trace is on the issue.'),
    ('sela', 'Focus order for NAV-11 looks right in the preview. Approved https://github.com/acme/web/pull/489'),
    ('mira', 'Thanks. NAV-2 is next once NAV-7 merges; the preview still ignores relay drift.'),
    ('aurora-lark', 'Queued NAV-2 for Juniper behind NAV-8. Both will follow the drift overlay decision.'),
    ('aurora-admiral', 'Noted for the Thursday review. Raise NAV-1 in the Starbase if the cold pass slips.'),
)
# With --late-after: what arrives after the capture build has joined.
LATE = (
    ('sela', 'Focus order for NAV-11 still looks right after the rebase.'),
    ('mira', '@aurora-lark can you take NAV-2 next, once NAV-7 merges?'),
    ('aurora-lark', 'Accepted. Handing NAV-2 to Juniper now.'),
)
# With --comms: activity for the signed-in capture nick.
COMMS = (
    ('mira', '@{nick} Can you confirm the relay rehearsal window?'),
    ('tavi', '@{nick} The cold-cache pilot passed on the review laptop.'),
    ('aurora-lark', '@{nick} The navigation runbook is ready for sign-off.'),
)
# With --repeats: NAV-1 and pull request 492 named again, and two references
# that cannot be resolved.
REPEATS = (
    ('tavi', 'Pulled https://github.com/acme/web/pull/492 onto the pilot laptop: NAV-1 pans hold at 41 ms warm.'),
    ('sela', 'I could not open NAV-99 or https://github.com/acme/vault/pull/7 from here.'),
    ('mira', 'Then https://github.com/acme/web/pull/492 merges first, and NAV-1 closes after the review.'),
)
# With --repeats and --late-after: a late pull request, whose tile loads in place.
LATE_REPEATS = (
    ('aurora-lark', 'Juniper opened https://github.com/acme/web/pull/491 for the worker pool.'),
)
STATUS = 'Lark is delegating NAV-2 to Juniper'
# With --thread: two requests to the captain, the steps it reports on each
# (seconds before each), and the replies in each thread. A reply to `reply`
# answers the earlier reply of that index instead of the request.
THREADS = (
    {
        'attributed': 'On behalf of Mira (GPT-6): aurora-lark, please run the chart check.',
        'ask': 'aurora-lark: capture a chart-pan baseline on the pilot laptop before the review.',
        'steps': (('accepted', 1), ('reasoning', 2), ('tool', 3), ('reply', 3), ('completed', 2)),
        'replies': (
            ('aurora-lark', 'Baseline captured: 41 ms warm, 87 ms on the first seam crossing. Wren closed NAV-6.', None),
            ('tavi', 'Matches what I saw on the pilot laptop this morning.', None),
            ('mira', 'Thanks. Then NAV-6 is settled for the review.', 0),
        ),
    },
    {
        'attributed': 'On behalf of Mira (GPT-6): aurora-lark, can you check NAV-2?',
        'ask': 'aurora-lark: can you take NAV-2 next, once NAV-7 merges? The preview still ignores relay drift.',
        'steps': (('accepted', 1), ('model', 2), ('tool', 3)),
        'replies': (
            ('aurora-lark', 'Accepted. Juniper starts on NAV-2 once the drift overlay lands.', None),
        ),
    },
)

# With --reactions: (index in LINES, who, reaction). People only.
REACTIONS = (
    (1, 'mira', '\N{THUMBS UP SIGN}'),
    (1, 'tavi', '\N{THUMBS UP SIGN}'),
    (1, 'sela', '\N{PARTY POPPER}'),
    (4, 'mira', '\N{HEAVY BLACK HEART}\N{VARIATION SELECTOR-16}'),
    (4, 'tavi', '\N{THUMBS UP SIGN}'),
    (4, 'sela', '\N{EYES}'),
    (7, 'tavi', '\N{EYES}'),
)
# With --reactions and --thread: a stop reaction on the running request
# (the last thread's), from a person.
STOP_REACTION = ('sela', '\N{RAISED HAND}')

SPEAKERS = ('mira', 'tavi', 'sela', 'aurora-lark', 'aurora-admiral', 'aurora-ouzel', 'aurora-vireo', 'aurora-castor')
