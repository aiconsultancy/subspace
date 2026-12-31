import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  type CollaborationFixture,
  collaborationFixture,
  decisionStream,
  updateEvents,
} from "./decision-collaboration-fixture";
import { testDatabase } from "./entra-stack";

type Decision = { id: string; identifier: string; version: number };
const path = (decision: Decision) => `/decisions/${decision.id}`;

for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !testDatabase)(`${engine} decision live updates`, () => {
    let fixture: CollaborationFixture;
    beforeEach(async () => {
      fixture = await collaborationFixture(engine);
    }, 15_000);
    afterEach(() => fixture?.close());

    const create = (fields: object) =>
      fixture.json<Decision>(201, fixture.admin, "/decisions", "POST", {
        projectId: fixture.projectId,
        title: "Choose an approach",
        decision: "Choose how to proceed.",
        decidedOn: "2026-01-01",
        ...fields,
      });
    const expected = (decision: Decision, action: string) => ({
      event: "decisionChanged",
      data: {
        action,
        actorType: "human",
        decisionId: decision.id,
        projectId: fixture.projectId,
        identifier: decision.identifier,
      },
    });

    test("only the recipient receives updated counts, including reads from a second tab", async () => {
      const { admin, assignee, lead, json, projectId } = fixture;
      const response = await fixture.call("/api/v1/updates?badges=true", assignee.token);
      expect(response.status).toBe(200);
      const stream = updateEvents(response);
      const counts = () => json(200, assignee, "/notifications/unread-counts");
      try {
        expect(await stream.next()).toEqual({ event: "ready", data: { badges: true } });
        for (const recipient of [lead, assignee]) {
          await json(201, admin, "/issues", "POST", {
            projectId,
            title: "Check the deployment",
            summary: "Check the deployment",
            assigneeId: recipient.id,
          });
        }
        expect(await stream.next()).toEqual({
          event: "notificationsChanged",
          data: await counts(),
        });
        expect(await counts()).toMatchObject({ total: 1 });
        await json(200, assignee, "/notifications/read-all", "POST", {});
        expect(await stream.next()).toEqual({
          event: "notificationsChanged",
          data: { total: 0, groups: [] },
        });
      } finally {
        await stream.close();
      }
    }, 20000);

    test("publishes lifecycle events for unlinked decisions without sending inbox notices", async () => {
      const { admin, assignee, lead, json, projectId } = fixture;
      const stream = await decisionStream(fixture, projectId);
      try {
        expect(await stream.next()).toEqual({ event: "ready", data: null });
        const logged = await create({ status: "proposed", assigneeId: assignee.id });
        expect(await stream.next()).toEqual(expected(logged, "decision.logged"));
        const edited = await json<Decision>(200, admin, path(logged), "PUT", {
          title: "Choose a revised approach",
          version: logged.version,
        });
        expect(await stream.next()).toEqual(expected(logged, "decision.updated"));
        const reassigned = await json<Decision>(200, admin, path(edited), "PUT", {
          assigneeId: lead.id,
          version: edited.version,
        });
        expect(await stream.next()).toEqual(expected(logged, "decision.updated"));
        await json(200, lead, `${path(reassigned)}/status`, "PUT", {
          status: "accepted",
          version: reassigned.version,
        });
        expect(await stream.next()).toEqual(expected(logged, "decision.statusChanged"));

        const successor = await create({ status: "accepted", supersedesId: logged.id });
        expect(await stream.next()).toEqual(expected(logged, "decision.superseded"));
        expect(await stream.next()).toEqual(expected(successor, "decision.logged"));
        const pending = await create({ status: "proposed", assigneeId: lead.id });
        expect(await stream.next()).toEqual(expected(pending, "decision.logged"));
        await json(200, admin, `${path(pending)}/status`, "PUT", {
          status: "withdrawn",
          withdrawalReason: "The proposal is no longer needed.",
          version: pending.version,
        });
        expect(await stream.next()).toEqual(expected(pending, "decision.statusChanged"));
        for (const recipient of [admin, assignee, lead]) {
          expect(await json(200, recipient, "/notifications")).toEqual({
            items: [],
            nextCursor: null,
          });
        }
      } finally {
        await stream.close();
      }
    });

    test("publishes answer and comment events only to the subscribed project", async () => {
      const { admin, lead, json, projectId, outsideId } = fixture;
      const decision = await create({ status: "accepted" });
      const outside = await create({ projectId: outsideId, status: "accepted" });
      const stream = await decisionStream(fixture, projectId);
      const change = (item: Decision) =>
        json(200, lead, `${path(item)}/answer`, "PUT", {
          version: item.version,
          status: "rejected",
          reason: "Reconsider",
        });
      try {
        expect(await stream.next()).toEqual({ event: "ready", data: null });
        await change(outside);
        await change(decision);
        expect(await stream.next()).toEqual(expected(decision, "decision.answerChanged"));
        const list = `${path(decision)}/comments`;
        const comment = await json<{ id: string }>(201, admin, list, "POST", {
          body: "Discuss the answer.",
        });
        expect(await stream.next()).toEqual(expected(decision, "comment.created"));
        const item = `${list}/${comment.id}`;
        await json(200, admin, item, "PUT", { version: 1, body: "Discuss the answer." });
        await json(200, admin, item, "PUT", { version: 1, body: "A new comment body." });
        expect(await stream.next()).toEqual(expected(decision, "comment.edited"));
        await json(200, admin, `${item}/delete`, "POST", { version: 2 });
        expect(await stream.next()).toEqual(expected(decision, "comment.deleted"));
      } finally {
        await stream.close();
      }
    });
  });
}
