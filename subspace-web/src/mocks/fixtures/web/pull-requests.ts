/** Pull requests of the Customer portal's repository, `marsh/portal`. */
import {
  pullRequest,
  repository,
} from "@/mocks/fixtures/pull-request-seeds.ts";

import { webId } from "./ids.ts";

import type { IssuePullRequest } from "@/integrations/issues/types.ts";

const portal = repository("portal");

function portalPull(
  number: number,
  fields: Omit<Parameters<typeof pullRequest>[0], "id" | "number">,
) {
  return pullRequest(
    { ...fields, id: webId("pullRequest", number), number },
    portal,
  );
}

export const portalPullRequests = {
  paymentCard: portalPull(14, {
    title: "Replace a payment card from the Billing page",
    headBranch: "replace-card",
    author: "rui",
    state: "merged",
    at: "2026-11-19T11:28:00Z",
    completion: "merged",
  }),
  invoicePdf: portalPull(16, {
    title: "Make a PDF of any invoice",
    headBranch: "invoice-pdf",
    author: "rui",
    state: "merged",
    at: "2026-11-17T16:24:00Z",
    completion: "merged",
  }),
  invoices: portalPull(17, {
    title: "Show invoices on the Billing page",
    headBranch: "billing-invoices",
    author: "lynx",
    state: "merged",
    at: "2026-11-20T15:08:00Z",
    completion: "merged",
  }),
  testedBuild: portalPull(18, {
    title: "Release the build that passed the checks",
    headBranch: "release-tested-build",
    author: "moss",
    state: "merged",
    at: "2026-11-24T15:12:00Z",
    completion: "merged",
  }),
  usageTotals: portalPull(21, {
    title: "Read daily totals for the usage chart",
    headBranch: "usage-daily-totals",
    author: "rui",
    state: "merged",
    at: "2026-11-26T14:42:00Z",
    completion: "merged",
  }),
  rollBack: portalPull(22, {
    title: "Go back to the last release with one command",
    headBranch: "roll-back",
    author: "moss",
    state: "merged",
    at: "2026-12-01T11:40:00Z",
    completion: "merged",
  }),
  receipts: portalPull(23, {
    title: "Send a receipt after each payment",
    headBranch: "payment-receipts",
    author: "lynx",
    state: "open",
    at: "2026-12-03T12:38:00Z",
  }),
  usageWarning: portalPull(24, {
    title: "Warn customers at 80% of their daily limit",
    headBranch: "usage-warning",
    author: "perseus",
    state: "open",
    at: "2026-12-03T10:48:00Z",
  }),
  changePlan: portalPull(25, {
    title: "Add the Change plan page",
    headBranch: "change-plan",
    author: "perseus",
    state: "open",
    isDraft: true,
    at: "2026-12-03T15:30:00Z",
  }),
  planCharge: portalPull(26, {
    title: "Charge the difference when a plan goes up",
    headBranch: "plan-change-charge",
    author: "lynx",
    state: "open",
    at: "2026-12-03T15:04:00Z",
  }),
  customerList: portalPull(27, {
    title: "Release to a list of customers first",
    headBranch: "release-to-some",
    author: "moss",
    state: "merged",
    at: "2026-12-03T16:48:00Z",
    completion: "merged",
  }),
} as const;

export const webIssuePullRequests: Readonly<
  Record<string, readonly IssuePullRequest[]>
> = {
  "WEB-2": [portalPullRequests.invoices],
  "WEB-3": [portalPullRequests.changePlan],
  "WEB-4": [portalPullRequests.receipts],
  "WEB-5": [portalPullRequests.usageTotals],
  "WEB-7": [portalPullRequests.planCharge],
  "WEB-9": [portalPullRequests.invoicePdf],
  "WEB-11": [portalPullRequests.usageWarning],
  "WEB-22": [portalPullRequests.paymentCard],
  "WEB-29": [portalPullRequests.testedBuild],
  "WEB-30": [portalPullRequests.rollBack],
  "WEB-31": [portalPullRequests.customerList],
};
