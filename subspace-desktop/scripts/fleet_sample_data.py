"""The Example fleet of the shared sample data, for the Stargate Fleet API fixture.

It belongs to the records in `subspace-web/src/mocks/fixtures/`, in the
shapes `fleet_api_test_server.py` builds. Keep the two in step: every issue,
decision and pull request named here must exist there and say the same, which
`test-sample-data.py` checks. The durations fit the sample time, 17:45 UTC on
3 December 2026.

A ship's registration ID is its captain's IRC nick, which is how Channels
finds the ship of a channel.
"""

from fleet_api_test_server import (Activity, Story, binary_change, captain, checkout, context, done, git, member, pull,
                                   queue_counts, request_progress, running, ship, text_change, waiting)

FLEET_ID = '00000000-0000-4000-8000-000000000040'
PORTAL = 'marsh/portal'
TRACKER = 'marsh/tracker'
MODEL = 'example-model-2'  # the one model the web app's agents name

SECOND_CHANGE = '''Refuse a second change while the first is running (WEB-7)

**Keep** the charge and the plan change in one transaction, as **WEB-DOC-2** says.

1. Lock the customer's account until the change has finished.
2. Answer `409` to a second request, and change nothing.
3. Charge once when the same `Idempotency-Key` comes twice.

Then test two changes at once, beside the test for a refused card:

```sh
pnpm test plan-changes
```'''


def beacon(c):
    return ship('example-perseus', 'Beacon', captain(c, 'example-perseus', 'Perseus', 'irc', 'opencode',
                queue_counts(0, 0, 64, 1), 25,
                request_progress(c, 1482, [('completed', 98, 'done'), ('tool', 4, 'running')]), MODEL),
                PORTAL, [
        member('lynx', 'Lynx', 'Billing', [
            context('portal', observed=True,
                    current=running(c, SECOND_CHANGE, 'Running tests',
                                    'The account is locked for the whole change. 17 of 18 tests pass; the one for '
                                    'two changes at once is still running.', 25),
                    queued=[waiting(c, 'Export usage as a spreadsheet (WEB-12)', 31)],
                    recent=[done(c, 'Check the sums against 40 past changes (WEB-3)', 100, 42),
                            done(c, 'Email a receipt after each payment (WEB-4)', 305, 88)],
                    recent_count=21,
                    git_state=git(c, 'plan-change-charge', '6d20f9a', 3, 0, 4, PORTAL),
                    pr=pull(PORTAL, 26, 'Charge the difference when a plan goes up', 'open', 'running')),
            context('tracker',
                    recent=[done(c, 'Rotate agent tokens before they expire (PLAT-12)', 1930, 54)],
                    git_state=git(c, 'rotate-agent-tokens', 'c41b7e8', 2, 1, 0, TRACKER),
                    pr=pull(TRACKER, 47, 'Rotate agent tokens before they expire', 'open', 'passing')),
        ], model=MODEL, subagents=[dict(id='ses-lynx-1', title='test-runner · plan changes', updatedAt=c.ago(1))]),
    ], peers=True)


def anvil(c):
    return ship('example-moss', 'Anvil', captain(c, 'example-moss', 'Moss', 'irc', 'opencode',
                queue_counts(0, 0, 38), 190, request_progress(c, 733, [('completed', 190, 'done')]), MODEL),
                TRACKER, [], peers=True)


def compass(c):
    return ship('example-juno', 'Compass', captain(c, 'example-juno', 'Juno', 'irc', 'opencode',
                queue_counts(0, 0, 27, 1), 3230, model=MODEL), TRACKER, [])


def harbour(c):
    return ship('example-sable', 'Harbour', captain(c, 'example-sable', 'Sable', 'irc', 'opencode',
                queue_counts(0, 0, 45), 60, request_progress(c, 604, [('completed', 60, 'done')]), MODEL),
                TRACKER, [])


# Lynx's checkout for marsh/portal#26: the sum on the branch, and the lock still in the working copy.
COMMITTED = (
    text_change('src/billing/charge-today.ts', 'added', 12, 0,
                '@@ -0,0 +1,12 @@\n'
                '+import type { Period, Plan } from "./types.ts";\n+\n'
                '+/** What a customer pays today for a bigger plan, in pence. */\n'
                '+export function chargeToday(from: Plan, to: Plan, period: Period) {\n'
                '+  if (to.monthlyPence <= from.monthlyPence) return 0;\n+\n'
                '+  const difference = to.monthlyPence - from.monthlyPence;\n+\n'
                '+  return Math.round(\n+    (difference * period.daysLeft) / period.days,\n+  );\n+}\n'),
    text_change('src/billing/plan-changes.ts', 'modified', 10, 4,
                '@@ -21,6 +21,12 @@\n export async function changePlan(request: PlanChange) {\n'
                '   const account = await accounts.read(request.accountId);\n'
                '-  await accounts.setPlan(account, request.plan);\n-\n'
                '-  return account;\n'
                '+  const charge = chargeToday(account.plan, request.plan, account.period);\n+\n'
                '+  if (charge !== request.expectedCharge) throw new ChargeChanged(charge);\n+\n'
                '+  return transaction(async (tx) => {\n'
                '+    await payments.take(tx, account, charge, request.key);\n'
                '+    await accounts.setPlan(tx, account, request.plan);\n'
                '+    return account;\n+  });\n }\n',
                '@@ -48 +54 @@\n-export const retries = 1;\n+export const retries = 0;\n'),
)
WORKING = (
    binary_change('fixtures/past-changes.db', 'modified', b'MARSH\x00\x01' + bytes(range(170)),
                  b'MARSH\x00\x02' + bytes(range(240))),
    binary_change('fixtures/refused-cards.db', 'removed', b'MARSH\x00\x01' + bytes(range(90))),
    text_change('src/billing/account-lock.ts', 'added', 6, 0,
                '@@ -0,0 +1,6 @@\n'
                '+/** Holds one account for one change; a second change is refused with 409. */\n'
                '+export async function withAccountLock<T>(id: string, change: () => Promise<T>) {\n'
                '+  const lock = await locks.tryAcquire(`plan-change:${id}`);\n'
                '+  if (!lock) throw new ChangeRunning(id);\n'
                '+  return change().finally(() => lock.release());\n+}\n'),
    text_change('src/billing/plan-changes.test.ts', 'modified', 6, 0,
                '@@ -62,2 +62,8 @@\n });\n+\n'
                '+test("refuses a second change while the first is running", async () => {\n'
                '+  const first = changePlan(toBusiness);\n'
                '+  await expect(changePlan(toBusiness)).rejects.toThrow(ChangeRunning);\n'
                '+  expect((await first).plan).toBe("business");\n+});\n \n'),
)

EXAMPLE = Story(
    name='Example fleet', hostname='example-vm-01', admiral=('example-rowan', 'Rowan', 'opencode', MODEL),
    ships=(beacon, anvil, compass, harbour),
    checkouts={('example-perseus', 'lynx'): checkout('portal', COMMITTED, WORKING)},
    activity=Activity(
        MODEL, 'plan-changes', 'Plan change check passed.',
        'Read the spec again before trying a card that is refused.', 'docs/plan-changes.md',
        'WEB-DOC-2, revision 2.', 'The Change plan page runs against the test API. I am trying a card that is refused.'),
    pool=('Export usage as a spreadsheet (WEB-12)', 'Write the rate-limit guide (PLAT-24)',
          'Export audit events as CSV (PLAT-25)', 'Show token expiry in the account menu (PLAT-17)'),
    pr_number=48, tick=0)
