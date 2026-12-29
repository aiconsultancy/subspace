import { describe, expect, it } from "vitest";

import { reviewerRule } from "@/test/decision-approval.ts";
import { get, json, send } from "@/test/mock-requests.ts";

import { designRuleVersion, linkedIssues } from "@/mocks/fixtures/decisions.ts";
import { people } from "@/mocks/fixtures/people.ts";
import { setPersona } from "@/mocks/state.ts";
import { projectOf } from "./decisions-store.ts";

interface Page {
  readonly items: {
    identifier: string;
    status: string;
    [key: string]: unknown;
  }[];
  readonly nextCursor: string | null;
}

describe("the decisions mock", () => {
  describe("the decisions mock: reading", () => {
    it("lists proposed decisions newest first", async () => {
      const page = await json<Page>(await get("/decisions?status=proposed"));

      expect(page.items.map((item) => item.identifier)).toStrictEqual([
        "D-00025-WEB",
        "D-00024-WEB",
        "D-00023-WEB",
        "D-00042-PLAT",
        "D-00021-WEB",
        "D-00041-PLAT",
        "D-00012-MOB",
        "D-00040-PLAT",
        "D-00039-PLAT",
        "D-00009-MOB",
      ]);
    });

    it("counts every status for the filters, ignoring the status", async () => {
      const counts = await json<Record<string, number>>(
        await get("/decisions/counts?project=MOB"),
      );

      expect(counts).toStrictEqual({
        proposed: 2,
        accepted: 1,
        rejected: 1,
        superseded: 0,
        withdrawn: 0,
        total: 4,
      });
    });

    it("intersects repeated project IDs with access before paging and counting", async () => {
      const mobile = projectOf("MOB")?.id;
      const query = `projectIds=00000000-0000-4000-8000-000000000000&projectIds=${mobile}`;

      const page = await json<Page>(
        await get(`/decisions?${query}&limit=1&status=proposed`),
      );

      expect(page.items.map((row) => row.identifier)).toStrictEqual([
        "D-00012-MOB",
      ]);
      await expect(
        json(await get(`/decisions/counts?${query}`)),
      ).resolves.toMatchObject({ total: 4 });
      setPersona("viewer");
      await expect(
        json(await get(`/decisions/counts?${query}`)),
      ).resolves.toMatchObject({ total: 0 });
    });

    it("uses the first and last UUIDs, and validates all repeated values", async () => {
      const mobile = projectOf("MOB")?.id;
      const web = projectOf("WEB")?.id;
      const query = `projectIds=${mobile}&projectIds=${web}`;

      for (const project of [mobile, web]) {
        const filter = `${query}&project=${project}`;
        const page = await json<Page>(await get(`/decisions?${filter}`));

        const counts = await json<{ total: number }>(
          await get(`/decisions/counts?${filter}`),
        );

        expect(page.items.length).toBeGreaterThan(0);
        expect(counts.total).toBeGreaterThan(0);
      }

      const unknown = `${query}&project=00000000-0000-4000-8000-000000000000`;
      await expect(
        json(await get(`/decisions?${unknown}`)),
      ).resolves.toMatchObject({ items: [] });
      await expect(
        json(await get(`/decisions/counts?${unknown}`)),
      ).resolves.toMatchObject({ total: 0 });

      for (const route of ["/decisions", "/decisions/counts"]) {
        const response = await get(`${route}?${query}&projectIds=invalid`);
        expect(response.status).toBe(400);
      }
    });

    it("keeps a viewer to the projects it can read", async () => {
      setPersona("viewer");

      const page = await json<Page>(await get("/decisions?project=MOB"));
      const one = await get("/decisions/D-00012-MOB");

      expect(page.items).toHaveLength(0);
      expect(one.status).toBe(404);
    });

    it("lists and counts only the links the person can read", async () => {
      setPersona("viewer");

      const detail = await json<{
        issues: { items: { identifier: string }[]; count: number };
      }>(await get("/decisions/D-00042-PLAT"));

      expect(
        detail.issues.items.map((issue) => issue.identifier),
      ).toStrictEqual(["PLAT-12", "PLAT-17", "PLAT-31"]);
      expect(detail.issues.count).toBe(3);
    });

    it("finds a decision by identifier in any case", async () => {
      const response = await get("/decisions/d-00042-plat");

      await expect(json(response)).resolves.toMatchObject({
        identifier: "D-00042-PLAT",
        canAnswer: true,
        canReassign: true,
        canWithdraw: true,
      });
    });

    it("lists the people a proposal can be assigned to", async () => {
      const page = await json<{ items: { displayName: string }[] }>(
        await get("/users?project=PLAT&decisionAssignees=true&limit=200"),
      );

      expect(page.items.map((person) => person.displayName)).toStrictEqual([
        "Ada Kim",
        "Rui Barros",
        "Jane Adeyemi",
        "Joe Santos",
      ]);
    });
  });

  describe("the decisions mock: answering", () => {
    it("accepts an answer with the current version", async () => {
      const response = await send("PUT", "/decisions/D-00042-PLAT/status", {
        status: "accepted",
        version: 1,
        selectedOptionId: "thirty-days",
      });

      expect(response.status).toBe(200);
      await expect(json(response)).resolves.toMatchObject({
        status: "accepted",
        selectedOptionId: "thirty-days",
        version: 2,
        decidedOn: "2026-12-02",
        answeredAt: expect.any(String),
      });
    });

    it("records the answer's fields as the API names them", async () => {
      await send("PUT", "/decisions/D-00042-PLAT/status", {
        status: "accepted",
        version: 1,
        selectedOptionId: "thirty-days",
        answerNotes: "Fine for now.",
      });

      const { items } = await json<{
        items: { number: number; changedFields: string[] }[];
      }>(await get("/decisions/D-00042-PLAT/revisions"));

      expect(
        items.find((item) => item.number === 2)?.changedFields,
      ).toStrictEqual(["status", "selectedOptionId", "answerNotes", "madeBy"]);
    });

    it("refuses a stale version with the current one", async () => {
      const response = await send("PUT", "/decisions/D-00042-PLAT/status", {
        status: "rejected",
        version: 0,
      });

      expect(response.status).toBe(409);
      await expect(json(response)).resolves.toMatchObject({
        currentVersion: 1,
      });
    });

    it("asks for notes an option requires", async () => {
      const response = await send("PUT", "/decisions/D-00042-PLAT/status", {
        status: "accepted",
        version: 1,
        selectedOptionId: "seven-days",
      });

      expect(response.status).toBe(400);
      await expect(json(response)).resolves.toMatchObject({
        detail: "Add notes for this option.",
      });
    });

    it("refuses an answer from someone the proposal is not assigned to", async () => {
      setPersona("contributor");

      const response = await send("PUT", "/decisions/D-00040-PLAT/status", {
        status: "accepted",
        version: 2,
      });

      expect(response.status).toBe(403);
    });

    it("refuses a vote under a changed reviewer rule", async () => {
      const response = await send("PUT", "/decisions/D-00041-PLAT/status", {
        status: "accepted",
        version: 1,
        selectedOptionId: "approve-design",
        approvalRuleVersion: "00000000-0000-4000-8000-000000004999",
      });

      expect(response.status).toBe(409);
      await expect(json(response)).resolves.toMatchObject({
        detail:
          "The approval rule changed. Read the current decision before voting.",
        currentVersion: 1,
      });
    });

    it("refuses a comment on a reviewer's sign-off", async () => {
      const response = await send("PUT", "/decisions/D-00041-PLAT/status", {
        status: "accepted",
        version: 1,
        selectedOptionId: "approve-design",
        approvalRuleVersion: designRuleVersion,
        answerNotes: "Looks good.",
      });

      expect(response.status).toBe(400);
      await expect(json(response)).resolves.toMatchObject({
        detail: "Send approval feedback with Request changes.",
      });
    });

    it("lets only a selected reviewer vote", async () => {
      reviewerRule("D-00041-PLAT").apply();
      setPersona("contributor");

      const response = await send("PUT", "/decisions/D-00041-PLAT/status", {
        status: "accepted",
        version: 1,
        selectedOptionId: "approve-design",
      });

      expect(response.status).toBe(403);
    });

    it.each([
      ["admin", people.ada.id],
      ["contributor", people.rui.id],
    ] as const)(
      "accepts an independent sign-off from the selected %s",
      async (persona, reviewer) => {
        setPersona(persona);

        const response = await send("PUT", "/decisions/D-00041-PLAT/status", {
          status: "accepted",
          version: 1,
          selectedOptionId: "approve-design",
          approvalRuleVersion: designRuleVersion,
        });

        await expect(json(response)).resolves.toMatchObject({
          status: "accepted",
          approvalProgress: { approvedBy: [reviewer] },
        });
      },
    );

    it("asks for revision notes on a changes request", async () => {
      const response = await send("PUT", "/decisions/D-00041-PLAT/status", {
        status: "rejected",
        version: 1,
        selectedOptionId: "request-changes",
      });

      expect(response.status).toBe(400);
    });

    it("withdraws a proposal with a reason", async () => {
      const response = await send("PUT", "/decisions/D-00042-PLAT/status", {
        status: "withdrawn",
        version: 1,
        withdrawalReason: "Overtaken by the new plan.",
      });

      await expect(json(response)).resolves.toMatchObject({
        status: "withdrawn",
        withdrawalReason: "Overtaken by the new plan.",
      });
    });
  });

  describe("the decisions mock: lifecycle and logging", () => {
    it("reassigns a proposal and refuses someone who cannot answer", async () => {
      const saved = await send("PUT", "/decisions/D-00042-PLAT", {
        version: 1,
        assigneeId: people.rui.id,
      });

      const refused = await send("PUT", "/decisions/D-00042-PLAT", {
        version: 2,
        assigneeId: people.noor.id,
      });

      await expect(json(saved)).resolves.toMatchObject({
        assigneeId: people.rui.id,
      });
      expect(refused.status).toBe(400);
    });

    it("sets a linked primary issue", async () => {
      const first = linkedIssues.plat12.id;

      const response = await send("PUT", "/decisions/D-00042-PLAT", {
        version: 1,
        primaryIssueId: first,
      });

      await expect(json(response)).resolves.toMatchObject({
        primaryIssueId: first,
      });
    });

    it("logs a decision with the next identifier", async () => {
      const response = await send("POST", "/decisions", {
        projectId: "00000000-0000-4000-8000-000000000201",
        title: "Use one queue",
        decidedOn: "2026-12-01",
        decision: "One queue for all jobs.",
        status: "accepted",
        madeByType: "human",
        madeByUserId: people.ada.id,
        evidenceKind: "meeting",
        evidenceReference: "Planning, 1 December",
        issueIds: [],
        supersedesId: null,
      });

      expect(response.status).toBe(201);
      await expect(json(response)).resolves.toMatchObject({
        identifier: "D-00043-PLAT",
        title: "Use one queue",
        decidedOn: "2026-12-01",
        answeredAt: null,
      });
    });

    it("refuses logging for a viewer", async () => {
      setPersona("viewer");

      const response = await send("POST", "/decisions", {
        projectId: "00000000-0000-4000-8000-000000000201",
        title: "Use one queue",
        decidedOn: "2026-12-01",
        decision: "One queue for all jobs.",
        status: "accepted",
        madeByType: "human",
        madeByUserId: people.noor.id,
        evidenceKind: "meeting",
        evidenceReference: "Planning",
      });

      expect(response.status).toBe(403);
    });
  });
});
