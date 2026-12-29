/** Templates for new documents: the organisation's, and those of two projects. */
import { customTypeIds } from "./document-types.ts";
import { projects } from "./projects.ts";

import type { DocumentTemplate } from "@/integrations/documents/types.ts";

/** A template as the API keeps it. The mock adds what the persona may do. */
export type FixtureTemplate = Omit<DocumentTemplate, "canManage">;

const organisation: FixtureTemplate["home"] = { kind: "organisation" };

function project(key: string): FixtureTemplate["home"] {
  const { id } = projects.find((item) => item.key === key) ?? { id: "" };

  return { kind: "project", projectId: id };
}

export const templateIds = {
  releasePlan: "00000000-0000-4000-8000-000000000961",
  decisionBackground: "00000000-0000-4000-8000-000000000962",
  handover: "00000000-0000-4000-8000-000000000963",
  supportAnswer: "00000000-0000-4000-8000-000000000964",
  weeklyBilling: "00000000-0000-4000-8000-000000000965",
  trialReport: "00000000-0000-4000-8000-000000000966",
} as const;

export const documentTemplates: readonly FixtureTemplate[] = [
  {
    id: templateIds.releasePlan,
    home: organisation,
    title: "Release plan",
    documentTypeId: customTypeIds.releasePlan,
    version: 2,
    updatedAt: "2026-11-24T09:30:00Z",
    archivedAt: null,
    content: [
      "# What goes out",
      "",
      "Name the issues, and what a customer will notice.",
      "",
      "# Who gets it first",
      "",
      "| Group | Date | How many people |",
      "| --- | --- | ---: |",
      "|  |  |  |",
      "",
      "# When we stop",
      "",
      "Say which number stops the release, and who may stop it.",
      "",
      "# How we go back",
    ].join("\n"),
  },
  {
    id: templateIds.decisionBackground,
    home: organisation,
    title: "Decision background",
    documentTypeId: null,
    version: 1,
    updatedAt: "2026-10-19T13:10:00Z",
    archivedAt: null,
    content: [
      "# What we have to decide",
      "",
      "# What we know",
      "",
      "Numbers first, with where each one comes from.",
      "",
      "# The choices",
      "",
      "| Choice | Good | Bad |",
      "| --- | --- | --- |",
      "|  |  |  |",
      "",
      "# What we suggest, and why",
    ].join("\n"),
  },
  {
    // Its type is no longer in use, so a copy gets none.
    id: templateIds.handover,
    home: organisation,
    title: "Handover to another team",
    documentTypeId: customTypeIds.handover,
    version: 1,
    updatedAt: "2026-09-08T08:45:00Z",
    archivedAt: null,
    content: [
      "# What you are taking over",
      "",
      "# What is open",
      "",
      "- [ ] ",
      "",
      "# Who to ask",
    ].join("\n"),
  },
  {
    id: templateIds.supportAnswer,
    home: project("WEB"),
    title: "Answer for the support guide",
    documentTypeId: customTypeIds.runbook,
    version: 3,
    updatedAt: "2026-12-01T15:20:00Z",
    archivedAt: null,
    content: [
      "# What the customer asks",
      "",
      "Write it as they do, in one line.",
      "",
      "# What to look at",
      "",
      "1. Open their Billing page.",
      "2. ",
      "",
      "# What to reply",
      "",
      "> ",
      "",
      "# When to file an issue",
      "",
      "Say what must be wrong before support files one in WEB.",
    ].join("\n"),
  },
  {
    id: templateIds.weeklyBilling,
    home: project("WEB"),
    title: "Billing messages, week by week",
    documentTypeId: null,
    version: 2,
    updatedAt: "2026-11-16T10:05:00Z",
    archivedAt: "2026-11-16T10:05:00Z",
    content: [
      "| Reason | This week | Last week |",
      "| --- | ---: | ---: |",
      "| Invoice or receipt |  |  |",
      "| Part-month charge |  |  |",
      "| Limit |  |  |",
    ].join("\n"),
  },
  {
    id: templateIds.trialReport,
    home: project("MOB"),
    title: "Field trial report",
    documentTypeId: null,
    version: 1,
    updatedAt: "2026-11-30T11:00:00Z",
    archivedAt: null,
    content: [
      "# Where and when",
      "",
      "# What worked without a signal",
      "",
      "# What did not",
      "",
      "Name the phone, and how long it was offline.",
    ].join("\n"),
  },
];
