/** Beacon's checkouts from the shared Example fleet story. */
import type {
  CrewCheckout,
  CrewDiffFile,
} from "@/integrations/fleets/types.ts";

export const beaconCheckouts: CrewCheckout[] = [
  {
    member: "lynx",
    name: "Lynx",
    project: "portal",
    branch: "plan-change-charge",
    head: "6d20f9a",
    changedFiles: 4,
  },
  {
    member: "lynx",
    name: "Lynx",
    project: "tracker",
    branch: "rotate-agent-tokens",
    head: "c41b7e8",
    changedFiles: 2,
  },
];

export const portalPatchTail =
  "@@ -48 +54 @@\n-export const retries = 1;\n+export const retries = 0;\n";

export const portalCommitted: CrewDiffFile[] = [
  {
    path: "src/billing/charge-today.ts",
    previousPath: null,
    status: "added",
    additions: 8,
    deletions: 0,
    patch:
      '@@ -0,0 +1,8 @@\n+import type { Period, Plan } from "./types.ts";\n+\n+/** What a customer pays today for a bigger plan, in pence. */\n+export function chargeToday(from: Plan, to: Plan, period: Period) {\n+  if (to.monthlyPence <= from.monthlyPence) return 0;\n+  const difference = to.monthlyPence - from.monthlyPence;\n+  return Math.round((difference * period.daysLeft) / period.days);\n+}\n',
  },
  {
    path: "src/billing/plan-changes.ts",
    previousPath: null,
    status: "modified",
    additions: 10,
    deletions: 4,
    patch:
      "@@ -21,6 +21,12 @@\n export async function changePlan(request: PlanChange) {\n   const account = await accounts.read(request.accountId);\n-  await accounts.setPlan(account, request.plan);\n-\n-  return account;\n+  const charge = chargeToday(account.plan, request.plan, account.period);\n+\n+  if (charge !== request.expectedCharge) throw new ChargeChanged(charge);\n+\n+  return transaction(async (tx) => {\n+    await payments.take(tx, account, charge, request.key);\n+    await accounts.setPlan(tx, account, request.plan);\n+    return account;\n+  });\n }\n",
    patchNextPage: "plan-changes-tail",
  },
];

export const portalWorking: CrewDiffFile[] = [
  {
    path: "fixtures/past-changes.db",
    previousPath: null,
    status: "modified",
    additions: null,
    deletions: null,
    binary: true,
    size: 247,
    patch: null,
  },
  {
    path: "fixtures/refused-cards.db",
    previousPath: null,
    status: "removed",
    additions: null,
    deletions: null,
    binary: true,
    size: 97,
    patch: null,
  },
  {
    path: "src/billing/account-lock.ts",
    previousPath: null,
    status: "added",
    additions: 6,
    deletions: 0,
    untracked: true,
    patch:
      "@@ -0,0 +1,6 @@\n+/** Holds one account for one change. */\n+export async function withAccountLock<T>(id: string, change: () => Promise<T>) {\n+  const lock = await locks.tryAcquire(id);\n+  if (!lock) throw new ChangeRunning(id);\n+  return change().finally(() => lock.release());\n+}\n",
  },
  {
    path: "src/billing/plan-changes.test.ts",
    previousPath: null,
    status: "modified",
    additions: 6,
    deletions: 0,
    patch:
      '@@ -62,2 +62,8 @@\n });\n+\n+test("refuses a second change while the first is running", async () => {\n+  const first = changePlan(toBusiness);\n+  await expect(changePlan(toBusiness)).rejects.toThrow(ChangeRunning);\n+  expect((await first).plan).toBe("business");\n+});\n \n',
  },
];

export const trackerCommitted: CrewDiffFile[] = [
  {
    path: "docs/agent-sessions.md",
    previousPath: "docs/agent-tokens.md",
    status: "renamed",
    additions: 1,
    deletions: 1,
    patch: "@@ -1 +1 @@\n-# Agent tokens\n+# Agent sessions\n",
  },
  {
    path: "test/agent-sessions.test.ts",
    previousPath: null,
    status: "modified",
    additions: 1,
    deletions: 1,
    patch:
      "@@ -4 +4 @@\n-  expect(session.expired).toBe(true);\n+  expect(session.refreshed).toBe(true);\n",
  },
];
