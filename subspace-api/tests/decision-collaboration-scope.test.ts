import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type CollaborationFixture, collaborationFixture } from "./decision-collaboration-fixture";
import { testDatabase } from "./entra-stack";

type Decision = { id: string; version: number };
type Notice = { id: string; decisionId: string; issueId: string | null };

for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !testDatabase)(
    `${engine} decision project scope`,
    () => {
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
      const path = (decision: Decision) => `/decisions/${decision.id}`;
      const change = (decision: Decision, body: object, who: typeof fixture.admin, code: number) =>
        fixture.json(code, who, `${path(decision)}/answer`, "PUT", {
          version: decision.version,
          ...body,
        });
      const notices = async (who: typeof fixture.admin, decision: Decision) =>
        (await fixture.json<{ items: Notice[] }>(200, who, "/notifications")).items.filter(
          (item) => item.decisionId === decision.id,
        );

      test("keeps decision comment notices visible after their linked issue moves out of scope", async () => {
        const { admin, lead, projectId, outsideId, org, run, json } = fixture;
        const issue = await json<{ id: string; version: number }>(201, admin, "/issues", "POST", {
          title: "Example issue",
          summary: "Example work",
          projectId,
        });
        const decision = await create({ issueIds: [issue.id], assigneeId: lead.id });
        const comment = await json<{ id: string }>(
          201,
          admin,
          `${path(decision)}/comments`,
          "POST",
          {
            body: "Discuss the linked work.",
          },
        );
        const [notice] = await notices(lead, decision);
        expect(notice).toMatchObject({
          type: "decisionCommentAdded",
          issueId: issue.id,
          commentId: comment.id,
        });

        const initiative = crypto.randomUUID();
        await run(
          "insert into initiatives (id, organisation_id, name, owner_id) values ($1, $2, $3, $4)",
          [initiative, org, "Example initiative", admin.id],
        );
        await run("update projects set initiative_id = $1 where id = $2", [initiative, projectId]);
        await run(
          "insert into project_memberships (organisation_id, project_id, user_id, role) values ($1, $2, $3, 'viewer')",
          [org, projectId, lead.id],
        );
        await run("update organisations set initiative_access_mode = 'scoped' where id = $1", [
          org,
        ]);
        expect(await notices(lead, decision)).toMatchObject([
          { id: notice!.id, issueId: issue.id },
        ]);

        const issuePath = `/issues/${issue.id}`;
        const move = { destinationProjectId: outsideId, version: issue.version };
        const { token } = await json<{ token: string }>(
          200,
          admin,
          `${issuePath}/move-preview`,
          "POST",
          move,
        );
        await json(200, admin, `${issuePath}/move`, "POST", { ...move, token });
        await json(404, lead, issuePath);
        expect(await notices(lead, decision)).toMatchObject([
          { id: notice!.id, issueId: null, commentId: comment.id },
        ]);
        expect(await json(200, lead, `/notifications/${notice!.id}/read`, "POST")).toMatchObject({
          issueId: null,
          isRead: true,
        });

        const reply = await json<{ id: string }>(201, lead, `${path(decision)}/comments`, "POST", {
          body: "Discuss the moved issue.",
          parentCommentId: comment.id,
        });
        expect(await notices(admin, decision)).toMatchObject([
          { issueId: issue.id, commentId: reply.id },
        ]);
      });

      test("project viewers may comment and archived projects reject both writes", async () => {
        const { admin, lead, reader, projectId, outsideId, org, run, json } = fixture;
        const decision = await create({ status: "accepted" });
        const archived = await create({ projectId: outsideId, status: "accepted" });
        await json(200, admin, `/projects/${outsideId}/archive`, "POST", {});
        expect(await json(200, admin, path(archived))).toMatchObject({ canChangeAnswer: false });
        await change(archived, { status: "proposed", reason: "Reopen" }, admin, 409);
        await json(409, admin, `${path(archived)}/comments`, "POST", {
          body: "Cannot write here.",
        });

        const initiative = crypto.randomUUID();
        await run(
          "insert into initiatives (id, organisation_id, name, owner_id) values ($1, $2, $3, $4)",
          [initiative, org, "Example initiative", admin.id],
        );
        await run("update projects set initiative_id = $1 where id = $2", [initiative, projectId]);
        await run("update organisations set initiative_access_mode = 'scoped' where id = $1", [
          org,
        ]);
        await run(
          "insert into project_memberships (organisation_id, project_id, user_id, role) values ($1, $2, $3, 'viewer')",
          [org, projectId, lead.id],
        );
        expect(await json(200, lead, path(decision))).toMatchObject({ canChangeAnswer: false });
        await change(decision, { status: "proposed", reason: "Reopen" }, lead, 403);
        await json(201, lead, `${path(decision)}/comments`, "POST", {
          body: "Read access is enough.",
        });
        await json(404, reader, `${path(decision)}/comments`);
      });
    },
  );
}
