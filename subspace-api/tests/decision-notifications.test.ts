import { expect, test } from "bun:test";
import { collaborationFixture } from "./decision-collaboration-fixture";
import { testDatabase } from "./entra-stack";

type Notification = { type: string; decisionId: string; actorKind: string };
const decisionTypes = ["decisionAnswerChanged", "decisionCommentAdded"] as const;

for (const engine of ["sqlite", "postgres"] as const) {
  test.skipIf(engine === "postgres" && !testDatabase)(
    `${engine} filters and marks decision notices by type, sender and importance`,
    async () => {
      const fixture = await collaborationFixture(engine);
      try {
        const { json, admin, lead, recorder, projectId } = fixture;
        const draft = await json<{ identifier: string; id: string; version: number }>(
          201,
          admin,
          "/decisions",
          "POST",
          {
            projectId,
            title: "Choose an approach",
            decision: "Choose how to proceed.",
            decidedOn: "2026-01-01",
            status: "proposed",
            assigneeId: lead.id,
          },
        );
        const path = `/decisions/${draft.id}`;
        const answered = await json<{ version: number }>(200, lead, `${path}/status`, "PUT", {
          version: draft.version,
          status: "accepted",
        });
        await json(200, admin, `${path}/answer`, "PUT", {
          version: answered.version,
          status: "rejected",
          reason: "Reconsider the proposal.",
        });
        await json(201, admin, `${path}/comments`, "POST", { body: "Discuss the approach." });
        await json(201, recorder, `${path}/comments`, "POST", { body: "Review the options." });
        await json(201, recorder, `${path}/comments`, "POST", {
          body: `@[Sam](member:${lead.id}), review this option.`,
        });

        const types = `types=${decisionTypes.join(",")}`;
        const list = async (filters: string) =>
          (await json<{ items: Notification[] }>(200, lead, `/notifications?${filters}`)).items;
        expect(await list(`${types}&from=agents`)).toMatchObject([
          {
            decisionId: draft.id,
            recordIdentifier: draft.identifier,
            type: "decisionCommentAdded",
            actorKind: "agent",
          },
        ]);
        expect(await list(`${types}&from=agents&important=true`)).toEqual([]);
        expect(await list("from=agents&important=true")).toMatchObject([{ type: "mentioned" }]);
        const people = await list(`${types}&from=people&important=true`);
        expect(people.map(({ type }) => type).sort()).toEqual([...decisionTypes]);

        const counts = (filters: string) =>
          json(200, lead, `/notifications/unread-counts?${filters}`);
        expect(await counts(`${types}&important=true`)).toEqual({
          total: 2,
          groups: decisionTypes.map((type) => ({ type, from: "people", count: 1 })),
        });
        expect(
          await json(200, lead, "/notifications/read-all", "POST", {
            types: decisionTypes,
            from: "people",
            important: true,
          }),
        ).toEqual({ count: 2 });
        expect(await counts(types)).toEqual({
          total: 1,
          groups: [{ type: "decisionCommentAdded", from: "agents", count: 1 }],
        });
      } finally {
        await fixture.close();
      }
    },
    15_000,
  );
}
