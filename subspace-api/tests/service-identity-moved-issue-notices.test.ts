/**
 * SUB-174 to-do 29: a service identity's comment notifies its decision's people, and a notice
 * never attaches a linked issue that has since moved to a project the reader cannot see, on
 * PostgreSQL and SQLite. The comment's notice row still names the issue (the database trigger
 * links the decision's first issue); the inbox read must not show it to that reader.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database as SqliteFile } from "bun:sqlite";
import pg from "pg";
import { agentKey, agentToken } from "./certificates";
import { type CollaborationFixture, collaborationFixture } from "./decision-collaboration-fixture";
import { testDatabase } from "./entra-stack";
import {
  enableServiceIdentitiesForTest,
  seedServiceIdentityForTest,
} from "./service-identity-stack";

const audience = "https://api.example.com";
type Notice = {
  id: string;
  type: string;
  title: string;
  body: string;
  decisionId: string | null;
  issueId: string | null;
  commentId: string | null;
  actorKind: string;
};

/** The issue a stored notice row names, read past the API. */
async function storedIssue(fixture: CollaborationFixture, id: string) {
  const statement = "select issue_id from issue_notifications where id = $1";
  const env = fixture.databaseEnv;
  if (env.DATABASE_BACKEND === "sqlite") {
    const file = new SqliteFile(env.SQLITE_DATABASE_PATH ?? "", { readonly: true });
    try {
      return (file.query(statement).get(id) as { issue_id: string } | null)?.issue_id;
    } finally {
      file.close();
    }
  }
  const client = new pg.Client({ connectionString: env.DATABASE_URL });
  await client.connect();
  try {
    return (await client.query<{ issue_id: string }>(statement, [id])).rows[0]?.issue_id;
  } finally {
    await client.end();
  }
}

for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !testDatabase)(
    `${engine}: a service comment's notice after its issue moves`,
    () => {
      let fixture: CollaborationFixture;
      beforeEach(async () => {
        fixture = await collaborationFixture(engine, { AGENT_TOKEN_AUDIENCE: audience });
      }, 20_000);
      afterEach(() => fixture?.close());

      test("names the decision and comment, never the issue the reader can no longer see", async () => {
        const { admin, lead, projectId, outsideId, org, run, json, call } = fixture;
        await enableServiceIdentitiesForTest(fixture.databaseEnv);
        const key = agentKey();
        const { agentId } = await seedServiceIdentityForTest(fixture.databaseEnv, {
          name: "Engineer-commenting",
          fleet: "example",
          projectId,
          createdById: admin.id,
          assigneeId: lead.id,
          key,
        });
        const issue = await json<{ id: string; version: number }>(201, admin, "/issues", "POST", {
          title: "Rotate the example certificates",
          summary: "Example work",
          projectId,
        });
        // A service identity reads and comments on its own proposals only, and links no issue itself:
        // it proposes, and an administrator links the issue.
        const service = async () => agentToken(key, audience);
        const proposed = await call("/api/v1/decisions", await service(), "POST", {
          projectId,
          title: "Choose a rotation window",
          decision: "Choose when to rotate.",
          decidedOn: "2026-01-01",
          assigneeId: lead.id,
        });
        const proposedText = await proposed.text();
        expect(proposed.status, proposedText).toBe(201);
        const decision = JSON.parse(proposedText) as { id: string; version: number };
        await json(200, admin, `/decisions/${decision.id}`, "PUT", {
          issueIds: [issue.id],
          version: decision.version,
        });

        // The lead keeps the decision's project, as a viewer, and cannot see the issue's new one.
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
        // In scoped access an agent reads through initiative membership, never a project's.
        await run(
          "insert into initiative_memberships (organisation_id, initiative_id, user_id, role) values ($1, $2, $3, 'contributor')",
          [org, initiative, agentId],
        );
        await run("update organisations set initiative_access_mode = 'scoped' where id = $1", [
          org,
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

        const commented = await call(
          `/api/v1/decisions/${decision.id}/comments`,
          await service(),
          "POST",
          { body: "The window is ready." },
        );
        const commentText = await commented.text();
        expect(commented.status, commentText).toBe(201);
        const comment = JSON.parse(commentText) as { id: string };

        const notices = async (who: typeof admin) =>
          (await json<{ items: Notice[] }>(200, who, "/notifications")).items.filter(
            (item) => item.commentId === comment.id,
          );
        const [notice, ...others] = await notices(lead);
        expect(others).toEqual([]);
        expect(notice).toMatchObject({
          type: "decisionCommentAdded",
          decisionId: decision.id,
          commentId: comment.id,
          issueId: null,
          actorKind: "agent",
          title: "Choose a rotation window",
        });
        expect(JSON.stringify(notice)).not.toContain(issue.id);
        expect(JSON.stringify(notice)).not.toContain("Rotate the example certificates");
        expect(await json(200, lead, `/notifications/${notice?.id}/read`, "POST")).toMatchObject({
          issueId: null,
          isRead: true,
        });
        // The stored row does name the issue: only the read hides it from this reader.
        expect(await storedIssue(fixture, notice?.id ?? "")).toBe(issue.id);
      });
    },
  );
}
