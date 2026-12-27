/** WEB-DOC-3 and WEB-DOC-4: the two release plans that three people sign. */
import { people } from "@/mocks/fixtures/people.ts";

import type { RevisionSeed } from "@/mocks/fixtures/document-seeds.ts";

const selfService = [
  "# What we release",
  "",
  "Self-service billing (WEB-1) goes from the 200 invited customers to all 3,400: invoices, receipts, and changing plan without support.",
  "",
  "# Steps",
  "",
  "| Step | Date | Who | What they get |",
  "| --- | --- | ---: | --- |",
  "| 1 | 14 December | 200 | Changing plan (WEB-3), on top of invoices |",
  "| 2 | 15 December | 1,000 | All of the new Billing pages (WEB-19) |",
  "| 3 | 18 December | 3,400 | All of the new Billing pages |",
  "",
  "Each step starts at 10:00, after a person has read the numbers from the step before.",
  "",
  "# Before step 1",
  "",
  "- [ ] The Change plan design is signed off (WEB-DOC-1)",
  "- [ ] A refused card has been tried from start to finish (WEB-3)",
  "- [ ] Receipts have reached the 20 test customers without a mistake (WEB-4)",
  "- [ ] The help pages are ready (WEB-18)",
  "",
  "# When we stop",
  "",
  "Any one of these takes everybody back to the old Billing page within five minutes:",
  "",
  "- More than 1 payment in 100 fails for a reason other than the card.",
  "- A customer is charged twice.",
  "- Support gets more than 40 billing messages in a day. A usual day has 24.",
  "",
  "# Who does what",
  "",
  "| Person | On the day |",
  "| --- | --- |",
  "| Noor Haddad | Tells support and customers when each step starts |",
  "| Rui Barros | Watches payments, and can stop the release |",
  "| Joe Santos | Reads the billing messages with support |",
  "| Perseus | Moves the customers, and posts the numbers each hour |",
  "",
  "# Afterwards",
  "",
  "The old Billing page stays for one more week. Then WEB-23 removes it.",
].join("\n");

const invoices = [
  "# What we release",
  "",
  "The new Invoices page (WEB-2), its PDFs (WEB-9) and replacing a card (WEB-22). Nobody can change their plan yet.",
  "",
  "# Steps",
  "",
  "| Step | Date | Who |",
  "| --- | --- | ---: |",
  "| 1 | 18 November | 20 test customers |",
  "| 2 | 20 November | 200 invited customers |",
  "",
  "# When we stop",
  "",
  "- An invoice shows an amount that differs from the one we sent.",
  "- A customer sees an invoice that is not theirs.",
  "",
  "Either one hides the page at once. Customers can still ask support for a copy.",
  "",
  "# How we check",
  "",
  "Lynx compares every invoice on the page with the stored one for all 220 customers, before each step.",
].join("\n");

export const selfServiceReleasePlan: readonly RevisionSeed[] = [
  {
    title: "Release plan: self-service billing",
    author: people.joe,
    createdAt: "2026-11-16T12:00:00Z",
    note: "For Ada, Rui and Jane to sign once WEB-4 is in review.",
    content: selfService,
  },
];

export const invoicesReleasePlan: readonly RevisionSeed[] = [
  {
    title: "Release plan: invoices",
    author: people.joe,
    createdAt: "2026-11-17T15:00:00Z",
    note: null,
    content: invoices,
  },
];
