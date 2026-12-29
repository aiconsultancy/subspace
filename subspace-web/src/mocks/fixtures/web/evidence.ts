/** Evidence on the Customer portal's issues: what was checked, on what, and the result. */
import { webId } from "./ids.ts";
import { portalPullRequests as pulls } from "./pull-requests.ts";

import type { EvidenceSeed } from "@/mocks/fixtures/evidence-seeds.ts";
import type { PictureName } from "@/mocks/fixtures/pictures.ts";

function images(first: number, ...names: readonly PictureName[]) {
  return names.map((picture, index) => ({
    id: webId("image", first + index),
    picture,
  }));
}

export const webEvidenceSeeds: readonly EvidenceSeed[] = [
  {
    id: webId("evidence", 1),
    issue: "WEB-2",
    title: "Invoices show on the Billing page, on a laptop and a phone",
    note: "Signed in as Larkfield Studio, one of the 20 test customers. The page used to say “write to support”; it now lists every invoice with its status, amount and PDF.\n\n- Compared 412 invoices with the stored ones for all 20 customers: no differences.\n- The list opens in 0.5 seconds with 96 invoices, the most that any test customer has.\n- At 390 pixels wide the table becomes a list, and nothing scrolls sideways.",
    by: "lynx",
    at: "2026-11-19T11:00:00Z",
    pullRequestUrl: pulls.invoices.url,
    commitSha: "3f8c21d",
    images: images(
      1,
      "invoices-before.webp",
      "invoices-after.webp",
      "invoices-mobile.webp",
    ),
  },
  {
    id: webId("evidence", 2),
    issue: "WEB-2",
    title: "Two customers found an invoice without help",
    note: "Watched Larkfield Studio and one other customer look for an old invoice. Both found it in under 15 seconds. One first looked for it under Settings, so the menu item now says **Billing**, not Account.",
    by: "jane",
    at: "2026-11-20T13:30:00Z",
  },
  {
    id: webId("evidence", 3),
    issue: "WEB-4",
    title: "One receipt for each payment, also when an address refuses it",
    note: "Paid three invoices with a test card and read the emails in two mail apps, light and dark.\n\n- The amount, the VAT and the invoice number match the invoice.\n- Sent the same payment event five times: one receipt.\n- One of three addresses refused the email. The other two got theirs, and Billing marks the one that did not.",
    by: "lynx",
    at: "2026-12-03T12:35:00Z",
    pullRequestUrl: pulls.receipts.url,
    commitSha: "a72be90",
    images: images(11, "receipt-email.webp", "receipt-settings.webp"),
  },
  {
    id: webId("evidence", 4),
    issue: "WEB-5",
    title: "The usage chart is drawn in 0.6 seconds, down from 4.2",
    note: "Opened the Usage page 200 times for each account, before and after, on a mid-range laptop over a 4G profile. Times are the 95th percentile.\n\n| Account | Before | After |\n| --- | ---: | ---: |\n| Small | 1.9 s | 0.4 s |\n| Typical | 4.2 s | 0.6 s |\n| Largest | 5.3 s | 0.8 s |\n\nThe totals match the calls they replace for 30 days of three accounts.",
    by: "rui",
    at: "2026-11-26T14:10:00Z",
    pullRequestUrl: pulls.usageTotals.url,
    commitSha: "58d9e04",
    images: images(
      21,
      "usage-timings.webp",
      "usage-before.webp",
      "usage-after.webp",
    ),
  },
  {
    id: webId("evidence", 5),
    issue: "WEB-9",
    title: "Every stored invoice opens as a PDF",
    note: "Made a PDF of all 8,204 invoices, and compared the total on each with the stored amount: no differences. The oldest is from May 2019. A PDF takes 0.3 seconds to make and is 41 KB on average.",
    by: "rui",
    at: "2026-11-17T16:20:00Z",
    pullRequestUrl: pulls.invoicePdf.url,
    commitSha: "c10b7fa",
  },
  {
    id: webId("evidence", 6),
    issue: "WEB-11",
    title: "The warning goes out once, at 80%",
    note: "Ran a test account up to its limit of 50,000 calls.\n\n- At 40,000 calls: one email and one banner, within a minute.\n- From there to 50,000: nothing more.\n- Raised the limit to 100,000: the banner went away.\n- Next day, at 80% again: one new email.",
    by: "perseus",
    at: "2026-12-03T10:45:00Z",
    pullRequestUrl: pulls.usageWarning.url,
    commitSha: "7e36d1b",
  },
  {
    id: webId("evidence", 7),
    issue: "WEB-22",
    title: "A new card pays the failed invoice at once",
    note: "Used a test card that has expired, then replaced it on the Billing page. The failed payment went through four seconds later. We store the last four digits and nothing else; I checked the logs and the database for the full number.",
    by: "rui",
    at: "2026-11-19T11:20:00Z",
    pullRequestUrl: pulls.paymentCard.url,
    commitSha: "91c4e6f",
  },
  {
    id: webId("evidence", 8),
    issue: "WEB-29",
    title: "What we release is what we tested",
    note: "Compared every file of the last three releases with the build that passed the checks: no differences. A release takes 3 minutes, down from 11, because nothing is built twice.",
    by: "moss",
    at: "2026-11-24T15:05:00Z",
    pullRequestUrl: pulls.testedBuild.url,
    commitSha: "d41f7a3",
  },
  {
    id: webId("evidence", 9),
    issue: "WEB-30",
    title: "The last release is back in 40 seconds",
    note: "Released a build with a broken Billing page to the test site, and ran the command. The page before it was back in 40 seconds, and stored invoices and cards did not change. Did it five times; the slowest took 48 seconds. The release plan allows five minutes.",
    by: "moss",
    at: "2026-12-01T11:30:00Z",
    pullRequestUrl: pulls.rollBack.url,
    commitSha: "0b6ec95",
  },
  {
    id: webId("evidence", 10),
    issue: "WEB-31",
    title: "Only the customers on the list get the new page",
    note: "Released to the 20 test customers, then signed in as each of them and as 20 others.\n\n- On the list: the new Billing page, all 20.\n- Not on it: the old page, all 20.\n- Took one customer off the list: the old page was back within 10 seconds.",
    by: "moss",
    at: "2026-12-03T16:40:00Z",
    pullRequestUrl: pulls.customerList.url,
    commitSha: "e8a5320",
  },
];
