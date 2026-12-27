import { describe, expect, it } from "vitest";

import {
  answersKeptByAgents,
  chatAnswers,
  decisionOf,
  openDecisionsOn,
  refusedAnswers,
  wrongVotes,
} from "@/test/dataset-decisions.ts";
import { distinct } from "@/test/dataset.ts";

import { decisions } from "./decisions.ts";
import { issueDocuments } from "./documents.ts";
import { people } from "./people.ts";

const { ada, jane, joe, rui } = people;

/** Every way a decision can stand has a sample, so each can be shown. */
describe("the sample decisions", () => {
  it.each(["PLAT", "WEB"])("have each status in %s", (project) => {
    expect(
      distinct(
        decisions
          .filter(({ projectKey }) => projectKey === project)
          .map(({ status }) => status),
      ),
    ).toStrictEqual([
      "accepted",
      "proposed",
      "rejected",
      "superseded",
      "withdrawn",
    ]);
  });

  it("have an approval that any one of several people can give", () => {
    expect(decisionOf("D-00021-WEB")).toMatchObject({
      status: "proposed",
      approvalProgress: {
        mode: "any",
        approvers: [jane.id, joe.id],
        approvedBy: [],
      },
    });
  });

  it("have an approval by everyone that waits only for the signed-in person", () => {
    expect(decisionOf("D-00023-WEB")).toMatchObject({
      status: "proposed",
      approvalProgress: {
        mode: "all",
        approvers: [ada.id, rui.id, jane.id],
        approvedBy: [rui.id, jane.id],
      },
    });
  });

  it("have a completed approval by everyone", () => {
    const everyone = [jane.id, rui.id, ada.id];

    expect(decisionOf("D-00018-WEB")).toMatchObject({
      status: "accepted",
      approvalProgress: {
        mode: "all",
        approvers: everyone.toReversed().toSorted(),
        approvedBy: everyone,
      },
    });
  });

  it("have a single named approver", () => {
    expect(decisionOf("D-00022-WEB")).toMatchObject({
      status: "accepted",
      requiredApproverId: rui.id,
      answeredById: rui.id,
      chatAnswerSource: null,
    });
  });

  it("have changes asked for with notes, and a later revision", () => {
    const decision = decisionOf("D-00020-WEB");

    const design = issueDocuments.find(
      ({ reference }) => reference === "WEB-DOC-1",
    );

    expect(decision).toMatchObject({
      status: "rejected",
      choices: { designApproval: { documentRevision: 2 } },
    });
    expect(decision.choices?.designApproval?.revisionNotes).toMatch(/\S/u);
    expect(design?.revisions).toHaveLength(3);
  });

  it("have answers from Slack and from IRC, only to questions", () => {
    expect(decisionOf("D-00019-WEB").chatAnswerSource?.kind).toBe(
      "slackMessage",
    );
    expect(decisionOf("D-00017-WEB").chatAnswerSource?.kind).toBe("ircMessage");
    expect(distinct(chatAnswers.map(({ chat }) => chat))).toStrictEqual([
      "ircMessage",
      "slackMessage",
    ]);
    expect(chatAnswers.filter(({ approval }) => approval)).toStrictEqual([]);
  });

  it("have several open at once on one issue", () => {
    expect(openDecisionsOn("WEB-3").length).toBeGreaterThanOrEqual(3);
  });

  it("keep the date of the day they were logged, also once answered", () => {
    expect(
      decisions.map(({ identifier, decidedOn }) => [identifier, decidedOn]),
    ).toStrictEqual(
      decisions.map(({ identifier, createdAt }) => [
        identifier,
        createdAt.slice(0, 10),
      ]),
    );
  });

  it("are answered only by someone the API lets answer", () => {
    expect(refusedAnswers()).toStrictEqual([]);
  });

  it("name whoever chose the answer as the maker", () => {
    expect(answersKeptByAgents()).toStrictEqual([]);
  });

  it("carry only votes that their rule allows", () => {
    expect(wrongVotes()).toStrictEqual([]);
  });
});
