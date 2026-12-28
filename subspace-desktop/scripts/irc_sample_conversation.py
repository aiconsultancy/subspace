"""The channel conversation of the shared sample data, for Channels captures.

It belongs to the records in `subspace-web/src/mocks/fixtures/`: the Example
fleet, its captain Perseus on Beacon, and the Customer portal project (`WEB`).
Every key named here must exist there and say the same: `test-sample-data.py`
checks the keys, the people, the captains and the channels.

Ada is the person the sample data signs in as, so the capture build is her
connection and no line here is hers. A capture gives every line about the same
time, whatever it is, so no line may name a time of day.
"""

from irc_conversation import Conversation, Thread

SAMPLE = Conversation(
    prefix='example-',
    captain='example-perseus',
    asker='rui',
    channel='#example-beacon',
    # The channels and captains of the Example fleet in `fixtures/fleets.ts`.
    topics={
        '#example-starbase': 'Example fleet Starbase: people, the rear admiral and every captain',
        '#example-command': 'Example fleet command: the rear admiral and its captains',
        '#example-anvil': 'Anvil: builds and releases',
        '#example-beacon': 'Beacon: changing plan in the customer portal, WEB-3',
        '#example-compass': 'Compass: search',
        '#example-harbour': 'Harbour: the comment endpoint and its limits',
    },
    ship_channels={
        'example-moss': '#example-anvil',
        'example-perseus': '#example-beacon',
        'example-juno': '#example-compass',
        'example-sable': '#example-harbour',
    },
    speakers=('rui', 'jane', 'joe', 'example-perseus', 'example-rowan', 'example-moss', 'example-juno', 'example-sable'),
    lines=(
        ('rui', 'example-perseus, how far is changing plan? Ada has the last approval on the release plan, D-00023-WEB.'),
        ('example-perseus', 'WEB-3 works against the test API with revision 3 of the design. You can move between all the '
                            'plans and see the amount before you confirm.'),
        ('joe', 'Is it the exact amount? Customers told us they do not mind paying more, they mind not knowing.'),
        ('example-perseus', 'Yes. The page shows the number that the API charges. Lynx checked the sums against 40 past '
                            'changes: 38 match to the penny, and support had rounded the other two by hand.'),
        ('jane', 'Revision 3 reads much better on a phone. I am going through D-00021-WEB now.'),
        ('example-perseus', 'Thank you. Joe, one question is yours: what should happen when a team is too big for the plan '
                            'it picks? It is D-00024-WEB, with three options.'),
        ('joe', 'Thanks. I will answer it there.'),
        ('example-rowan', 'Noted. Beacon stays on the customer portal until 18 December.'),
    ),
    status='Trying the Change plan page with a refused card',
    threads=(
        Thread(
            ask='example-perseus: what does a customer see when their card is refused half way through a change?',
            steps=(('accepted', 1), ('reasoning', 2), ('tool', 3), ('reply', 3), ('completed', 2)),
            replies=(
                ('example-perseus', 'I tried it on the test API. Their plan stays as it was, nothing is charged, and the '
                                    'page asks for another card.', None),
                ('joe', 'Good. That is the part support worried about.', None),
                ('rui', 'Then only the approvals are left before 14 December.', 0),
            ),
        ),
        Thread(
            ask='example-perseus: please try a refused card on the page itself too, from start to finish, for WEB-3.',
            steps=(('accepted', 1), ('model', 2), ('tool', 3)),
            replies=(
                ('example-perseus', 'Accepted. I am trying the whole page with a card that is refused.', None),
            ),
        ),
    ),
    reactions=(
        (1, 'rui', '\N{THUMBS UP SIGN}'),
        (3, 'joe', '\N{THUMBS UP SIGN}'),
        (3, 'rui', '\N{PARTY POPPER}'),
        (4, 'joe', '\N{THUMBS UP SIGN}'),
    ),
)
