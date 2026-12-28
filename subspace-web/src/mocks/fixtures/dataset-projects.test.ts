import { describe, expect, it } from "vitest";

import { maxDocumentLevels } from "@/integrations/documents/types.ts";
import { ancestorsOf } from "@/mocks/handlers/documents-store.ts";
import {
  deadKeys,
  deadLinks,
  deadRevisions,
  distinct,
  documentTypesInUse,
  linkedDocuments,
  projectRecords,
  textCount,
  texts,
} from "@/test/dataset.ts";

import { fixtureChannels } from "./channels.ts";
import { issueDocuments, projectDocuments } from "./documents.ts";
import { notificationSeeds } from "./notifications.ts";

describe("the sample projects", () => {
  it.each(["PLAT", "MOB", "WEB"])(
    "give %s a description, updates with health, and milestones",
    (key) => {
      const { milestones, project, updates } = projectRecords(key);

      expect(project?.description).toMatch(/\S/u);
      expect(updates.length).toBeGreaterThan(1);
      expect(distinct(updates.map(({ health }) => health))).toStrictEqual([
        "atRisk",
        "onTrack",
      ]);
      expect(milestones.length).toBeGreaterThan(1);
    },
  );

  it("have issue documents of several types, with revisions to compare", () => {
    expect(documentTypesInUse.length).toBeGreaterThan(3);
    expect(
      issueDocuments.filter(({ revisions }) => revisions.length > 1).length,
    ).toBeGreaterThan(2);
  });

  it("have project documents with more than a line or two", () => {
    expect(
      projectDocuments
        .filter(({ archivedAt }) => archivedAt === null)
        .filter(({ content }) => content.split("\n").length < 5),
    ).toStrictEqual([]);
  });

  it("have a tree of pages as deep as the app allows", () => {
    const levels = projectDocuments.map(
      (document) => ancestorsOf(document).length + 1,
    );

    expect(Math.max(...levels)).toBe(maxDocumentLevels);
  });

  it("link an issue to documents of its project and its initiative", () => {
    expect(
      linkedDocuments("WEB-19").map(({ projectKey }) => projectKey),
    ).toStrictEqual(["WEB", "WEB", undefined]);
    expect(deadLinks()).toStrictEqual([]);
  });

  it("use the Customer portal brief in another project", () => {
    expect(
      projectDocuments.find(({ title }) => title === "Customer portal brief"),
    ).toMatchObject({ projectKey: "WEB", linkedProjectKeys: ["MOB"] });
  });

  it.each([
    ["inbox", notificationSeeds],
    ["channels", fixtureChannels],
  ])("mention the Customer portal in the %s", (_place, source) => {
    expect([...texts(source).values()].join("\n")).toMatch(/WEB-\d/u);
  });
});

/** A reader who follows a key in any text arrives at its record. */
describe("the keys in the sample texts", () => {
  it("are looked for in every fixture", () => {
    expect(textCount).toBeGreaterThan(1000);
  });

  it.each([
    ["issue", /\b(?:LEG|MOB|PLAT|WEB)-\d+\b/gu],
    ["decision", /\bD-\d{5}-(?:LEG|MOB|PLAT|WEB)\b/gu],
    ["document", /\b(?:LEG|MOB|PLAT|WEB)-DOC-\d+\b/gu],
    ["pull request", /\bmarsh\/[a-z-]+#\d+/gu],
    ["pull request's address", /https:\/\/[^\s"<>()]+\/pull\/\d+/gu],
  ])("lead to a record: %s", (_kind, pattern) => {
    expect(deadKeys(pattern)).toStrictEqual([]);
  });

  it("name only revisions that a document has", () => {
    expect(deadRevisions()).toStrictEqual([]);
  });
});
