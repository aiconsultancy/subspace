/**
 * What fails in the live portal, as Stargate's production monitoring files
 * it: one issue for each kind of failure, titled with the environment, the
 * service and the failure. It signs in as the fleet's rear admiral, so Rowan
 * is the creator. Neither failure is on a Billing page, so the release that
 * D-00023-WEB signs off can go ahead.
 */
import type { IssueSeed } from "@/mocks/fixtures/issues.ts";

const readsOnly =
  "Stargate filed this from the telemetry, which it can only read.";

export const productionFailures: readonly IssueSeed[] = [
  {
    key: "WEB-25",
    type: "tracker",
    title: "Portal production failures",
    summary: "What breaks for customers, filed as it happens.",
    description:
      "Stargate watches the live portal and files each new kind of failure here once, however often it happens. It only reads the telemetry.\n\nRui goes through the new ones every morning. A failure on a Billing page comes before everything else.",
    state: "triage",
    priority: 2,
    owner: "rui",
    assignee: null,
    labels: ["web"],
    created: "2026-11-30T09:00:00Z",
    updated: "2026-12-03T09:20:00Z",
    followers: ["rui"],
  },
  {
    key: "WEB-26",
    title: "[production] portal: PORTAL-42",
    summary: "The Team page stays empty when an invitation has expired.",
    description: `\`TypeError: Cannot read properties of null (reading 'expiresAt')\` on the Team page.\n\n- **Since:** 2 December 2026, 14:06 UTC\n- **How often:** 12 times in the first hour, for 5 customers\n- **Telemetry:** https://telemetry.example.com/portal/errors/PORTAL-42\n\n${readsOnly}`,
    state: "todo",
    priority: 2,
    owner: "rui",
    assignee: "perseus",
    createdBy: "rowan",
    labels: ["bug", "web"],
    parent: "WEB-25",
    created: "2026-12-02T15:06:00Z",
    updated: "2026-12-03T09:20:00Z",
  },
  {
    key: "WEB-27",
    title: "[production] portal: HTTP-5xx",
    summary: "The Usage page fails while the nightly totals run.",
    description: `\`GET /v1/usage/days\` answered 502 or 504.\n\n- **Since:** 3 December 2026, 02:05 UTC\n- **How often:** 41 of 1,900 requests in 15 minutes\n- **Telemetry:** https://telemetry.example.com/portal/requests?status=5xx\n\n${readsOnly}`,
    state: "triage",
    priority: 0,
    owner: null,
    assignee: null,
    createdBy: "rowan",
    parent: "WEB-25",
    created: "2026-12-03T02:20:00Z",
    updated: "2026-12-03T02:20:00Z",
  },
];
