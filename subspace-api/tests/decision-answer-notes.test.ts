import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { DecisionChoices, resolveChoice } from "../src/decision-choices";
import { resolveAnswerProvenance } from "../src/decision-provenance";
import { type ApprovalReads, canAnswerDecisionWith } from "../src/stores/decision-access/policy";
import { type DecisionJoin, decisionDto } from "../src/stores/decision-reads/contract";

const choices: typeof DecisionChoices.Type = {
  recommendedOptionId: "pilot",
  options: [
    { id: "pilot", label: "Pilot", notes: "optional" },
    { id: "all", label: "All routes", notes: "required" },
    { id: "later", label: "Later" },
  ],
};
const now = new Date("2026-12-02T09:00:00.000Z");
const proposal = { choices, chatExpiresAt: null, version: 1 };

type Answer = Partial<Parameters<typeof resolveChoice>[1]>;
const resolve = (answer: Answer, isAgent = false) =>
  Effect.runPromise(
    resolveChoice(proposal, { status: "accepted", version: 1, ...answer }, isAgent, now),
  );
const refuse = (answer: Answer, isAgent = false) =>
  Effect.runPromise(
    Effect.flip(
      resolveChoice(proposal, { status: "accepted", version: 1, ...answer }, isAgent, now),
    ),
  );

describe("decision answer notes", () => {
  test("trims accepted notes and keeps them with the selected option", async () => {
    expect(
      await resolve({ selectedOptionId: "all", answerNotes: "  Keep **literal** text.  " }),
    ).toEqual({
      selectedOptionId: "all",
      chatAnswerSource: null,
      answerNotes: "Keep **literal** text.",
    });
  });

  test("drops blank optional notes", async () => {
    expect(await resolve({ selectedOptionId: "pilot", answerNotes: "   " })).toMatchObject({
      answerNotes: null,
    });
  });

  test("requires notes on an option that needs them", async () => {
    expect(await refuse({ selectedOptionId: "all", answerNotes: " " })).toMatchObject({
      status: 400,
      detail: "Add notes for this option.",
    });
    expect(await refuse({ selectedOptionId: "all" })).toMatchObject({
      status: 400,
      detail: "Add notes for this option.",
    });
  });

  test("keeps a comment on either ordinary outcome", async () => {
    expect(await resolve({ selectedOptionId: "later", answerNotes: "  Agree.  " })).toMatchObject({
      selectedOptionId: "later",
      answerNotes: "Agree.",
    });
    expect(await resolve({ status: "rejected", answerNotes: "  Please recheck.  " })).toMatchObject(
      {
        selectedOptionId: null,
        answerNotes: "Please recheck.",
      },
    );
  });

  test("refuses comments through the chat answer routes", async () => {
    expect(
      await refuse({
        selectedOptionId: "pilot",
        answerNotes: "Chat notes.",
        chatAnswerSource: { kind: "ircMessage", reference: "msg-1" },
      }),
    ).toMatchObject({ status: 400, detail: "This answer doesn't take notes." });
    expect(
      await refuse({
        selectedOptionId: "pilot",
        answerNotes: "Slack notes.",
        chatAnswerSource: { kind: "slackMessage", reference: "C0123/1700000000.000100" },
      }),
    ).toMatchObject({ status: 400, detail: "This answer doesn't take notes." });
  });

  test("leaves agents out of answering a decision with options", async () => {
    expect(await refuse({ selectedOptionId: "pilot" }, true)).toMatchObject({ status: 403 });
  });
});

function proposed(
  fields: {
    recordedById?: string;
    status?: string;
    choices?: typeof DecisionChoices.Type | null;
    archivedAt?: Date | null;
  } = {},
) {
  return {
    decision: {
      recordedById: fields.recordedById ?? "owner",
      status: fields.status ?? "proposed",
      choices: fields.choices ?? null,
    },
    project: { archivedAt: fields.archivedAt ?? null },
  } as unknown as DecisionJoin;
}

const unread = () => Effect.die("no approval target is read in these cases");
const reads: ApprovalReads = {
  canReadTarget: unread,
  currentDocument: unread,
  hasDesignEvidence: unread,
  isCandidate: unread,
  documentType: unread,
  member: unread,
};
const canAnswer = (member: Parameters<typeof canAnswerDecisionWith>[1], row: DecisionJoin) =>
  Effect.runPromise(canAnswerDecisionWith(reads, member, null, row.decision, row.project));

describe("canAnswerDecisionWith without an initiative policy", () => {
  const person = { id: "owner", role: "member" as const, agentRank: null, source: "rest" as const };
  const captain = { ...person, id: "captain", agentRank: "captain" as const };

  test("lets a person answer a proposal on an active project, options included", async () => {
    expect(await canAnswer(person, proposed())).toBe(true);
    expect(await canAnswer(person, proposed({ choices }))).toBe(true);
  });

  test("lets an agent answer only its own decision, and never one with options", async () => {
    expect(await canAnswer(captain, proposed())).toBe(false);
    expect(await canAnswer(captain, proposed({ recordedById: "captain" }))).toBe(true);
    expect(await canAnswer(captain, proposed({ recordedById: "captain", choices }))).toBe(false);
  });

  test("lets a person answer through their agent's MCP session, but not a fleet agent", async () => {
    expect(await canAnswer({ ...person, source: "mcp" }, proposed({ choices }))).toBe(true);
    expect(await canAnswer({ ...person, source: "mcp" }, proposed())).toBe(true);
    const mcpCaptain = { ...captain, source: "mcp" as const };
    expect(await canAnswer(mcpCaptain, proposed({ recordedById: "captain", choices }))).toBe(false);
    expect(await canAnswer(mcpCaptain, proposed({ choices }))).toBe(false);
  });

  test("refuses decisions that are not proposed or sit on an archived project", async () => {
    expect(await canAnswer(person, proposed({ status: "accepted" }))).toBe(false);
    expect(await canAnswer(person, proposed({ archivedAt: now }))).toBe(false);
  });
});

describe("decision DTO answer notes", () => {
  const recorder = "00000000-0000-4000-8000-000000000003";
  const answered = {
    decision: {
      id: "00000000-0000-4000-8000-000000000010",
      identifier: "D-00001-NAV",
      title: "Route",
      decidedOn: "2026-12-01",
      status: "accepted",
      choices,
      selectedOptionId: "all",
      answerNotes: "Keep the cache.",
      chatExpiresAt: null,
      chatAnswerSource: null,
      tags: [],
      madeByType: "human",
      madeByUserId: recorder,
      madeByAgentName: null,
      madeByAgentRank: null,
      madeByAgentModel: null,
      evidenceKind: null,
      evidenceReference: null,
      evidenceExcerpt: null,
      recordedById: recorder,
      supersedesId: null,
      supersededById: null,
      decision: "Choose a route.",
      context: "",
      why: "",
      implications: "",
      alternatives: "",
      acceptedAt: now,
      acceptedByUserId: recorder,
      rejectedAt: null,
      rejectedByUserId: null,
      version: 2,
      createdAt: now,
      updatedAt: now,
      projectId: "00000000-0000-4000-8000-000000000020",
    },
    project: {
      id: "00000000-0000-4000-8000-000000000020",
      key: "NAV",
      name: "Navigation",
      archivedAt: null,
    },
    actor: {
      id: recorder,
      displayName: "Owner",
      active: true,
      agentRank: null,
      agentIrcNick: null,
    },
    maker: null,
    cursorTime: "2026-12-02T09:00:00.0000000+00:00",
  } as unknown as DecisionJoin;

  test("redacts a private alternative whenever the answer is hidden", () => {
    const row = {
      ...answered,
      decision: {
        ...answered.decision,
        selectedOptionId: null,
        customAnswer: "Private alternative",
      },
    };
    expect(decisionDto(row, [], new Map(), true).customAnswer).toBe("Private alternative");
    expect(decisionDto(row, [], new Map(), true, false).customAnswer).toBeNull();
  });

  test("shows the selected option and its notes while approval is visible", () => {
    expect(decisionDto(answered, [], new Map(), true)).toMatchObject({
      canAnswer: true,
      requiredApprover: null,
      choices,
      selectedOptionId: "all",
      answerNotes: "Keep the cache.",
    });
  });

  test("nulls the option and its notes when approval is hidden", () => {
    expect(decisionDto(answered, [], new Map(), true, false)).toMatchObject({
      canAnswer: true,
      choices: null,
      selectedOptionId: null,
      answerNotes: null,
    });
  });

  test("returns the answer's provenance with the answer, and hides it with the approval", () => {
    const answerProvenance = {
      channel: "mcpAgent",
      agentModel: "Claude Opus 5.5",
      evidenceKind: "agentConversation",
      evidenceReference: "Session 42",
      evidenceExcerpt: "Keep the cache.",
    } as const;
    const row = {
      ...answered,
      decision: { ...answered.decision, answerProvenance },
    } as unknown as DecisionJoin;
    expect(decisionDto(row, [], new Map(), true).answerProvenance).toEqual(answerProvenance);
    expect(decisionDto(row, [], new Map(), true, false).answerProvenance).toBeNull();
  });
});

describe("decision answer provenance", () => {
  const person = { agentRank: null, agentModel: null };
  const captain = { agentRank: "captain", agentModel: "example-model" };
  const empty = {
    agentModel: null,
    evidenceKind: null,
    evidenceReference: null,
    evidenceExcerpt: null,
  };
  const derive = (...args: Parameters<typeof resolveAnswerProvenance>) =>
    Effect.runPromise(resolveAnswerProvenance(...args));

  test("records the channel of the route the server states", async () => {
    for (const channel of ["decisions", "irc", "slack", "mcpApp"] as const)
      expect(await derive(person, { channel })).toEqual({ channel, ...empty });
  });

  test("refuses a person's agent that does not state its model", async () => {
    expect(
      await Effect.runPromise(
        Effect.flip(resolveAnswerProvenance(person, { channel: "mcpAgent" })),
      ),
    ).toMatchObject({
      status: 400,
      detail: "Answering for a person, put your model and version in onBehalf.agentModel.",
    });
    expect(
      await derive(person, { channel: "mcpAgent", onBehalf: { agentModel: "Claude Opus 5.5" } }),
    ).toEqual({ ...empty, channel: "mcpAgent", agentModel: "Claude Opus 5.5" });
  });

  test("records what a person's agent states about itself", async () => {
    expect(
      await derive(person, {
        channel: "mcpAgent",
        onBehalf: {
          agentModel: "Claude Opus 5.5",
          evidenceKind: "agentConversation",
          evidenceReference: "  Session 42  ",
          evidenceExcerpt: "   ",
        },
      }),
    ).toEqual({
      channel: "mcpAgent",
      agentModel: "Claude Opus 5.5",
      evidenceKind: "agentConversation",
      evidenceReference: "Session 42",
      evidenceExcerpt: null,
    });
  });

  test("records a fleet agent's registered model and refuses on-behalf details from it", async () => {
    for (const channel of ["decisions", "mcpAgent"] as const)
      expect(await derive(captain, { channel })).toEqual({
        ...empty,
        channel,
        agentModel: "example-model",
      });
    expect(
      await Effect.runPromise(
        Effect.flip(
          resolveAnswerProvenance(captain, {
            channel: "mcpAgent",
            onBehalf: { agentModel: "Other model" },
          }),
        ),
      ),
    ).toMatchObject({
      status: 400,
      detail: "A fleet agent answers as itself. Leave out on-behalf provenance.",
    });
  });
});

describe("alternative answers", () => {
  test("excludes approvals and proposals without options", async () => {
    const document = { issueId: "issue", documentId: "doc", documentRevision: 1 };
    for (const options of [
      null,
      { ...choices, documentApproval: document },
      { ...choices, designApproval: document },
    ]) {
      const result = await Effect.runPromise(
        Effect.flip(
          resolveChoice(
            { ...proposal, choices: options },
            { status: "accepted", version: 1, customAnswer: "Something else" },
            false,
            now,
          ),
        ),
      );
      expect(result.status).toBe(400);
    }
  });

  test("accepts a trimmed alternative without fabricating an option", async () => {
    expect(await resolve({ customAnswer: "  Try a smaller pilot  " })).toMatchObject({
      customAnswer: "Try a smaller pilot",
      selectedOptionId: null,
    });
  });
  test("rejects ambiguous, blank, oversized and unauthorised alternatives", async () => {
    for (const answer of [
      { customAnswer: " " },
      { customAnswer: "x".repeat(2001) },
      { customAnswer: "Other", selectedOptionId: "pilot" },
      { customAnswer: "Other", status: "rejected" as const },
    ]) {
      expect(await refuse(answer)).toMatchObject({ status: 400 });
    }
    expect(await refuse({ customAnswer: "Other" }, true)).toMatchObject({ status: 403 });
    expect(await refuse({ customAnswer: "Other", version: 0 })).toMatchObject({ status: 409 });
  });
});
