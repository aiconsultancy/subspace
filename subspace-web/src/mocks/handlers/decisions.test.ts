import { afterEach, describe, expect, it } from "vitest";

import { resetDecisionStore } from "@/mocks/fixtures/decisions-store.ts";
import { linkedIssues } from "@/mocks/fixtures/decisions.ts";
import { people } from "@/mocks/fixtures/people.ts";
import { setApiMode, setPersona } from "@/mocks/state.ts";

interface Page {
  readonly items: {
    identifier: string;
    status: string;
    [key: string]: unknown;
  }[];
  readonly nextCursor: string | null;
}

function url(path: string) {
  return new URL(`/api/v1${path}`, globalThis.location.origin);
}

const headers = { Authorization: "Bearer mock-token" };

async function get(path: string) {
  return fetch(url(path), { headers });
}

async function send(method: "POST" | "PUT", path: string, body: unknown) {
  return fetch(url(path), {
    method,
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function json<T>(response: Response) {
  return (await response.json()) as T;
}

describe("the decisions mock", () => {
  afterEach(() => {
    resetDecisionStore();
  });

  describe("the decisions mock: reading", () => {
    it("lists proposed decisions newest first", async () => {
      const page = await json<Page>(await get("/decisions?status=proposed"));

      expect(page.items.map((item) => item.identifier)).toStrictEqual([
        "D-00042-PLAT",
        "D-00041-PLAT",
        "D-00012-MOB",
        "D-00040-PLAT",
        "D-00039-PLAT",
        "D-00009-MOB",
      ]);
    });

    it("pages the log with an opaque cursor", async () => {
      const first = await json<Page>(await get("/decisions?limit=50"));

      expect(first.items).toHaveLength(50);
      expect(first.nextCursor).not.toBeNull();

      const second = await json<Page>(
        await get(`/decisions?limit=50&cursor=${String(first.nextCursor)}`),
      );

      expect(second.nextCursor).toBeNull();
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

    it("keeps a viewer to the projects it can read", async () => {
      setPersona("viewer");

      const page = await json<Page>(await get("/decisions?project=MOB"));
      const one = await get("/decisions/D-00012-MOB");

      expect(page.items).toHaveLength(0);
      expect(one.status).toBe(404);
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

    it("leaves the lifecycle out when serving today's API", async () => {
      setApiMode("today");

      const detail = await json<Record<string, unknown>>(
        await get("/decisions/D-00040-PLAT"),
      );

      const mine = await get("/decisions?assignedToMe=true");

      expect(detail).not.toHaveProperty("assigneeId");
      expect(detail).not.toHaveProperty("canReassign");
      expect(mine.status).toBe(400);
    });

    it("lists the people a proposal can be assigned to", async () => {
      const page = await json<{ items: { displayName: string }[] }>(
        await get("/users?project=PLAT&decisionAssignees=true&limit=200"),
      );

      expect(page.items.map((person) => person.displayName)).toStrictEqual([
        "Ada Kim",
        "Rui Barros",
      ]);
    });

    it("names each revision's changes", async () => {
      const decision = await json<{ id: string }>(
        await get("/decisions/D-00040-PLAT"),
      );

      const page = await json<{ items: { changedFields: string[] }[] }>(
        await get(`/decisions/${decision.id}/revisions?limit=50`),
      );

      expect(
        page.items.map((revision) => revision.changedFields),
      ).toStrictEqual([["created"], ["assigneeId"]]);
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
      });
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
        errors: { answerNotes: ["Add notes for this option."] },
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
