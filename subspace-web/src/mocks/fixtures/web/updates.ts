/** The Customer portal's weekly updates, newest first. */
import type { ProjectUpdateSeed } from "@/mocks/fixtures/project-updates.ts";

export const webUpdates: readonly ProjectUpdateSeed[] = [
  {
    id: "00000000-0000-4000-8000-000000000811",
    author: "joe",
    at: "2026-12-03T14:30:00Z",
    health: "onTrack",
    previousHealth: "atRisk",
    body: "**Customers can change plan on 14 December.** The design now shows what they pay before they confirm, and Rui signed off the spec yesterday.\n\n- Done: invoices (WEB-2), a fast usage chart (WEB-5)\n- In review: receipts (WEB-4), the limit warning (WEB-11)\n- Waiting for people: the design (D-00021-WEB) and the release plan (D-00023-WEB)",
  },
  {
    id: "00000000-0000-4000-8000-000000000812",
    author: "joe",
    at: "2026-11-27T15:00:00Z",
    health: "atRisk",
    previousHealth: "onTrack",
    body: "We lost three days while we settled when a plan change should start. D-00019-WEB has the answer: bigger plans at once, smaller ones at renewal.\n\nThe usage chart now opens in 0.6 seconds, down from 4.2 (WEB-5).",
  },
  {
    id: "00000000-0000-4000-8000-000000000813",
    author: "joe",
    at: "2026-11-20T16:00:00Z",
    health: "onTrack",
    body: "200 customers can see and download every invoice from today (WEB-2). The 20 test customers have had the page since Wednesday, and none of them has asked support for a copy.",
  },
];
