import { expect, test } from "bun:test";
import { Database as SqliteFile } from "bun:sqlite";
import { Effect } from "effect";
import type { AgentListener } from "../src/agent-listener";
import { openSqlite } from "../src/db/sqlite";
import { serviceRouteRefusal } from "../src/service-access";
import { findAgentsSqlite } from "../src/stores/agent-directory/sqlite";
import { agentKey, agentToken } from "./certificates";
import { sqliteServiceStack } from "./service-identity-stack";

test("a service identity is enrolled and confined on SQLite", async () => {
  const { fixture, audience, request, asOwner, owner, own, other, key, close } =
    await sqliteServiceStack();
  try {
    // Off until the deployment turns it on (service-identity-rollout.test.ts).
    const switchFile = new SqliteFile(fixture.path);
    switchFile.query("UPDATE service_identity_switch SET enabled = 1").run();
    switchFile.close();
    const enrolled = await asOwner("/service-identities", {
      name: "Engineer",
      model: "example-model",
      fleet: "example",
      projectId: own,
      certificate: key.certificate,
    });
    expect(enrolled.status).toBe(201);
    expect(await enrolled.json()).toMatchObject({ projectId: own, assigneeId: owner.id });

    const asService = async (path: string, body?: unknown) =>
      request(path, await agentToken(key, audience), body);
    const decision = await asService("/decisions", {
      projectId: own,
      title: "Update the fleet?",
      decidedOn: "2026-12-21",
      decision: "Choose how to update.",
    });
    expect(decision.status).toBe(201);
    expect(await decision.json()).toMatchObject({ projectId: own, assigneeId: owner.id });
    const refused = await asService("/decisions", {
      projectId: other,
      title: "Out of scope",
      decidedOn: "2026-12-21",
      decision: "Refused.",
    });
    expect(refused.status).toBe(404);
    const me = await asService("/me");
    expect(me.status).toBe(403);
    expect((await me.json()).detail).toBe(serviceRouteRefusal);

    // Reads: another project's decision is missing as one that does not exist is, a search
    // there finds nothing, and an approval target is never shown.
    const proposal = (projectId: string) => ({
      projectId,
      title: "Another question",
      decidedOn: "2026-12-21",
      decision: "Asked by the owner.",
    });
    const elsewhere = await asOwner("/decisions", proposal(other));
    expect(elsewhere.status).toBe(201);
    const elsewhereId = ((await elsewhere.json()) as { id: string }).id;
    const problemOf = async (response: Response) => {
      const { type, title, status, detail } = await response.json();
      return { type, title, status, detail };
    };
    const hidden = await asService(`/decisions/${elsewhereId}`);
    expect(hidden.status).toBe(404);
    expect(await problemOf(hidden)).toEqual(
      await problemOf(await asService(`/decisions/${crypto.randomUUID()}`)),
    );
    expect((await (await asService(`/decisions?project=${other}`)).json()).items).toEqual([]);
    expect(
      (await (await asService("/decisions?project=UPD")).json()).items.map(
        (item: { projectId: string }) => item.projectId,
      ),
    ).toEqual([own]);

    const issue = await asOwner("/issues", {
      projectId: own,
      title: "Document under review",
      summary: "Its document needs approval.",
    });
    expect(issue.status).toBe(201);
    const issueId = ((await issue.json()) as { id: string }).id;
    const approval = await asOwner("/decisions", { ...proposal(own), issueIds: [issueId] });
    expect(approval.status).toBe(201);
    const approvalId = ((await approval.json()) as { id: string }).id;
    const file = new SqliteFile(fixture.path);
    try {
      file.query("UPDATE project_decisions SET choices = ? WHERE id = ?").run(
        JSON.stringify({
          documentApproval: {
            issueId,
            documentId: crypto.randomUUID(),
            documentRevision: 1,
            documentReference: "UPD-1/design",
          },
          options: [
            { id: "approve-document", label: "Approve" },
            { id: "request-changes", label: "Request changes" },
          ],
          recommendedOptionId: "approve-document",
        }),
        approvalId,
      );
      const agentId = file.query("SELECT user_id FROM service_agents").get() as {
        user_id: string;
      };
      const organisation = file.query("SELECT provider, external_id FROM organisations").get() as {
        provider: string;
        external_id: string;
      };
      const listener = {
        provider: organisation.provider,
        externalOrganisation: organisation.external_id,
      } as AgentListener;
      expect(
        await Effect.runPromise(
          Effect.scoped(
            Effect.flatMap(openSqlite(fixture.path), (db) =>
              findAgentsSqlite(db, listener, "Engineer"),
            ),
          ),
        ),
      ).toEqual([]);

      // Its keys have the scope decisions alone, on SQLite too.
      const irc = await asOwner(`/agents/${agentId.user_id}/credentials`, {
        certificate: agentKey().certificate,
        scopes: ["irc"],
      });
      expect(irc.status).toBe(409);
    } finally {
      file.close();
    }
    const read = await (await asService(`/decisions/${approvalId}`)).json();
    expect(read.choices).toBeNull();
    expect(JSON.stringify(read)).not.toContain(issueId);
    expect((await (await asOwner(`/decisions/${approvalId}`)).json()).choices).not.toBeNull();
  } finally {
    await close();
  }
});
