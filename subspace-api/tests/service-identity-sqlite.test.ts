import { eq } from "drizzle-orm";
import { signedInAs } from "../src/identity";
import { users } from "../src/db/sqlite-schema";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { serviceAgentStoreSqlite } from "../src/stores/service-agents/sqlite";
import { expect, test } from "bun:test";
import { Database as SqliteFile } from "bun:sqlite";
import { Effect } from "effect";
import type { AgentListener } from "../src/agent-listener";
import { openSqlite } from "../src/db/sqlite";
import { serviceRouteRefusal } from "../src/service-access";
import { findAgentsSqlite } from "../src/stores/agent-directory/sqlite";
import { agentKey, agentToken, certificateDer, pem } from "./certificates";
import {
  enableServiceIdentitiesForTest,
  seedServiceIdentityForTest,
  sqliteServiceStack,
} from "./service-identity-stack";

test("a service identity is confined on SQLite", async () => {
  const { fixture, audience, request, asOwner, owner, own, other, key, env, close } =
    await sqliteServiceStack();
  try {
    const enrol = (name = "Engineer") =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const db = yield* openSqlite(fixture.path);
            const [person] = yield* db.select().from(users).where(eq(users.id, owner.id));
            const caller = {
              ...signedInAs(person!, "provisioned"),
              tokenExpiresAt: Date.now() + 60000,
            };
            const store = serviceAgentStoreSqlite(sqliteIssueActivity(db, () => Effect.void));
            return yield* Effect.result(
              store.enrolServiceAgent(caller, {
                name,
                model: "example-model",
                fleet: "example",
                projectId: own.toUpperCase(),
                certificate: key.certificate,
              }),
            );
          }),
        ),
      );
    expect(await enrol()).toMatchObject({ _tag: "Failure", failure: { status: 409 } });
    await enableServiceIdentitiesForTest(env);
    expect(await enrol()).toMatchObject({
      _tag: "Success",
      success: { projectId: own, assigneeId: owner.id },
    });

    expect(await enrol("Engineer-copy")).toMatchObject({
      _tag: "Failure",
      failure: { status: 409 },
    });
    const check = new SqliteFile(fixture.path, { readonly: true });
    try {
      expect(
        check.query("SELECT id FROM users WHERE display_name = 'Engineer-copy'").all(),
      ).toHaveLength(0);
      expect(
        check
          .query(
            "SELECT actor_id FROM audit_logs WHERE action IN ('serviceAgentEnrolled','agentCredentialAdded') ORDER BY action",
          )
          .all(),
      ).toEqual([{ actor_id: owner.id }, { actor_id: owner.id }]);
    } finally {
      check.close();
    }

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
    const fleets = await asService("/me/fleets");
    expect(fleets.status).toBe(200);
    expect(await fleets.json()).toEqual({ items: [] });

    // Reads: another project's decision is missing as one that does not exist is, and a search
    // there finds nothing. Approval decisions are never shown (below).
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

    const file = new SqliteFile(fixture.path);
    try {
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

    // Approval decisions, queued by the real document workflow, are never its to read, even after
    // their issue moves to another project.
    const approvals = await asOwner("/projects", {
      key: "APR",
      name: "Approvals",
      requiredHumanApprovalTypes: ["spec", "design"],
    });
    const approvalsId = ((await approvals.json()) as { id: string }).id;
    const reader = agentKey();
    await seedServiceIdentityForTest(env, {
      name: "Engineer-approvals",
      fleet: "example",
      projectId: approvalsId,
      createdById: owner.id,
      key: reader,
    });
    const issued = await asOwner("/fleets/example/enrolment-tokens", {});
    const writer = agentKey();
    const officer = await request(
      "/agents/enrol",
      ((await issued.json()) as { token: string }).token,
      {
        name: "Scribe",
        rank: "captain",
        ship: "Scribe-ship",
        model: "example-model",
        ircNick: "Scribe",
        certificate: writer.certificate,
        scopes: ["api"],
      },
    );
    expect(officer.status).toBe(201);
    const issue = await asOwner("/issues", {
      projectId: approvalsId,
      title: "Design the release dialog",
      summary: "Needs a spec and a design.",
    });
    const issueId = ((await issue.json()) as { id: string }).id;
    for (const type of ["spec", "design"]) {
      const document = await request(
        `/issues/${issueId}/documents`,
        await agentToken(writer, audience),
        { type, title: `Release dialog ${type}`, content: `The ${type} for the release dialog.` },
      );
      expect([type, document.status]).toEqual([type, 201]);
    }
    const queued = (await (await asOwner(`/decisions?project=${approvalsId}`)).json()).items as {
      id: string;
    }[];
    expect(queued).toHaveLength(2);
    const moved = await (await asOwner(`/issues/${issueId}`)).json();
    const args = { destinationProjectId: other, version: moved.version };
    const preview = await asOwner(`/issues/${issueId}/move-preview`, args);
    const move = await asOwner(`/issues/${issueId}/move`, {
      ...args,
      token: ((await preview.json()) as { token: string }).token,
    });
    expect(move.status).toBe(200);
    const asReader = async (path: string, body?: unknown) =>
      request(path, await agentToken(reader, audience), body);
    expect((await (await asReader(`/decisions?project=${approvalsId}`)).json()).items).toEqual([]);
    const missing = await problemOf(await asReader(`/decisions/${crypto.randomUUID()}`));
    for (const { id } of queued) {
      const read = await asReader(`/decisions/${id}`);
      expect(await problemOf(read)).toEqual(missing);
      expect((await asReader(`/decisions/${id}/comments`)).status).toBe(404);
      expect((await asReader(`/decisions/${id}/comments`, { body: "Seen." })).status).toBe(404);
    }
    expect((await (await asReader("/decisions?q=Approve")).json()).items).toEqual([]);

    // A decision it can read that supersedes an approval names neither the approval's ID nor its
    // summary to it; the owner sees both. Only an accepted decision is superseded: the approval is
    // marked so directly, as its approvers would.
    const accept = new SqliteFile(fixture.path);
    accept
      .query("UPDATE project_decisions SET status = 'accepted' WHERE id = ?")
      .run(queued[0]!.id);
    accept.close();
    const successor = await asOwner("/decisions", {
      projectId: approvalsId,
      title: "Replaces the spec approval",
      decidedOn: "2026-12-21",
      decision: "Superseded by a later choice.",
      supersedesId: queued[0]!.id,
    });
    expect(successor.status).toBe(201);
    const successorId = ((await successor.json()) as { id: string }).id;
    expect(await (await asOwner(`/decisions/${successorId}`)).json()).toMatchObject({
      supersedesId: queued[0]!.id,
    });
    const seen = await (await asReader(`/decisions/${successorId}`)).json();
    expect([seen.supersedesId, seen.supersedes]).toEqual([null, null]);
    const item = (await (await asReader(`/decisions?project=${approvalsId}`)).json()).items.find(
      (decision: { id: string }) => decision.id === successorId,
    );
    expect([item.supersedesId, item.supersedes ?? null]).toEqual([null, null]);
  } finally {
    await close();
  }
});

test("only an administrator replaces a service identity's assignee, on SQLite", async () => {
  const {
    fixture,
    env,
    audience,
    request,
    put,
    asOwner,
    putAsOwner,
    owner,
    own,
    key,
    member,
    close,
  } = await sqliteServiceStack();
  try {
    await enableServiceIdentitiesForTest(env);
    const { agentId } = await seedServiceIdentityForTest(env, {
      name: "Engineer",
      fleet: "example",
      projectId: own,
      createdById: owner.id,
      key,
    });
    const next = member("demelza");
    const path = `/service-identities/${agentId.toUpperCase()}/assignee`;
    const { version } = await (await asOwner(`/agents/${agentId}`)).json();

    const asService = async () => agentToken(key, audience);
    const refused = await put(path, await asService(), { assigneeId: next });
    expect(refused.status).toBe(403);
    expect((await refused.json()).detail).toBe(serviceRouteRefusal);
    expect((await putAsOwner(path, { assigneeId: crypto.randomUUID() })).status).toBe(400);
    expect(
      (await putAsOwner(`/service-identities/${owner.id}/assignee`, { assigneeId: next })).status,
    ).toBe(404);
    expect((await putAsOwner(path, { assigneeId: next, version: version + 1 })).status).toBe(409);
    expect((await putAsOwner(path, { assigneeId: next, version: null })).status).toBe(400);

    const changed = await putAsOwner(path, { assigneeId: next, version });
    expect(changed.status).toBe(200);
    // The stored agent ID, whatever case the path used.
    expect(await changed.json()).toEqual({
      agentId,
      projectId: own,
      assigneeId: next,
      version: version + 1,
    });
    const proposed = await request("/decisions", await asService(), {
      projectId: own,
      title: "Update the fleet?",
      decidedOn: "2026-12-21",
      decision: "Choose how to update.",
    });
    expect(await proposed.json()).toMatchObject({ assigneeId: next });
    const file = new SqliteFile(fixture.path);
    try {
      expect(
        file
          .query("SELECT entity_id FROM audit_logs WHERE action = 'serviceAgentAssigneeChanged'")
          .all(),
      ).toEqual([{ entity_id: agentId }]);
    } finally {
      file.close();
    }
  } finally {
    await close();
  }
});

test("an administrator can reassign while off, but a stale token role grants no scoped access", async () => {
  const stack = await sqliteServiceStack();
  try {
    await enableServiceIdentitiesForTest(stack.env);
    const { agentId } = await seedServiceIdentityForTest(stack.env, {
      name: "Engineer",
      fleet: "example",
      projectId: stack.own,
      createdById: stack.owner.id,
      key: stack.key,
    });
    const former = stack.member("elin");
    const file = new SqliteFile(stack.fixture.path);
    try {
      file.run("UPDATE service_identity_switch SET enabled = 0");
      file.run("UPDATE users SET token_role = 'admin' WHERE id = ?", [former]);
    } finally {
      file.close();
    }
    const assign = (assigneeId: string) =>
      stack.putAsOwner(`/service-identities/${agentId}/assignee`, { assigneeId });
    expect((await assign(former)).status).toBe(200);
    const scoped = new SqliteFile(stack.fixture.path);
    try {
      scoped.run("UPDATE organisations SET initiative_access_mode = 'scoped'");
    } finally {
      scoped.close();
    }
    expect((await assign(stack.owner.id)).status).toBe(200);
    expect((await assign(former)).status).toBe(400);
  } finally {
    await stack.close();
  }
});

test("a retired SQLite service identity needs the switch and a fresh key, consuming its mark", async () => {
  const { fixture, env, owner, own, other, member, key, close } = await sqliteServiceStack();
  try {
    await enableServiceIdentitiesForTest(env);
    const { agentId } = await seedServiceIdentityForTest(env, {
      name: "Engineer",
      fleet: "example",
      projectId: own,
      createdById: owner.id,
      key,
    });
    const file = new SqliteFile(fixture.path);
    try {
      file.run("UPDATE users SET active=0 WHERE id=?", [agentId]);
      file.run("UPDATE agent_credentials SET revoked_at=12345 WHERE user_id=?", [agentId]);
      file.run("UPDATE service_identity_switch SET enabled=0");
      const fresh = agentKey();
      const restore = (
        certificate: string,
        { actor = owner.id, projectId = own, stale = false } = {},
      ) =>
        Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const db = yield* openSqlite(fixture.path);
              const [person] = yield* db.select().from(users).where(eq(users.id, actor));
              const [agent] = yield* db.select().from(users).where(eq(users.id, agentId));
              const caller = {
                ...signedInAs(person!, "provisioned"),
                tokenExpiresAt: Date.now() + 60000,
              };
              const store = serviceAgentStoreSqlite(sqliteIssueActivity(db, () => Effect.void));
              return yield* Effect.result(
                store.restoreServiceAgent(caller, {
                  agentId,
                  projectId,
                  version: agent!.version - (stale ? 1 : 0),
                  certificate,
                }),
              );
            }),
          ),
        );
      expect(await restore(fresh.certificate)).toMatchObject({
        _tag: "Failure",
        failure: { status: 409 },
      });
      await enableServiceIdentitiesForTest(env);
      expect(await restore(fresh.certificate, { actor: member("reader") })).toMatchObject({
        _tag: "Failure",
        failure: { status: 403 },
      });
      expect(await restore(fresh.certificate, { stale: true })).toMatchObject({
        _tag: "Failure",
        failure: { status: 409 },
      });
      expect(await restore(fresh.certificate, { projectId: other })).toMatchObject({
        _tag: "Failure",
        failure: { status: 404 },
      });
      file.run(
        "UPDATE projects SET archived_at = CURRENT_TIMESTAMP, archived_by_user_id = ? WHERE id = ?",
        [owner.id, own],
      );
      try {
        expect(await restore(fresh.certificate)).toMatchObject({
          _tag: "Failure",
          failure: { status: 409, detail: "Service project unavailable." },
        });
      } finally {
        file.run("UPDATE projects SET archived_at=NULL, archived_by_user_id=NULL WHERE id=?", [
          own,
        ]);
      }
      expect(await restore(key.certificate)).toMatchObject({
        _tag: "Failure",
        failure: { status: 409 },
      });
      const renewed = pem(certificateDer(key.kind, key, { subject: "renewed" }));
      expect(await restore(renewed)).toMatchObject({ _tag: "Failure", failure: { status: 409 } });
      file.run(
        "CREATE TRIGGER reject_restore_audit BEFORE INSERT ON audit_logs BEGIN SELECT RAISE(ABORT, 'fixture'); END",
      );
      expect(await restore(fresh.certificate)).toMatchObject({ _tag: "Failure" });
      expect(file.query("SELECT active FROM users WHERE id=?").get(agentId)).toEqual({ active: 0 });
      expect(
        file
          .query("SELECT id FROM agent_credentials WHERE user_id=? AND revoked_at IS NULL")
          .all(agentId),
      ).toEqual([]);
      file.run("DROP TRIGGER reject_restore_audit");
      expect(await restore(fresh.certificate)).toMatchObject({
        _tag: "Success",
        success: { agentId },
      });
      expect(
        file.query("SELECT id FROM agent_credentials WHERE restore_service <> 0").all(),
      ).toEqual([]);
      file.run("UPDATE users SET active=0 WHERE id=?", [agentId]);
      expect(() =>
        file.run("UPDATE agent_credentials SET restore_service=1 WHERE user_id=?", [agentId]),
      ).toThrow();
      expect(() => file.run("UPDATE users SET active=1 WHERE id=?", [agentId])).toThrow();
    } finally {
      file.close();
    }
  } finally {
    await close();
  }
});
