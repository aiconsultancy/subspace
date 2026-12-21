import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { connect } from "node:net";
import { Effect, Exit } from "effect";
import { serviceGuardedTransaction } from "../src/stores/service-switch/guard";
import { serviceSwitchStorePostgres } from "../src/stores/service-switch/postgres";
import { disableServiceIdentities } from "../src/stores/service-switch/policy";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { type AgentListener, agentLookup } from "../src/agent-listener";
import { Database, databaseLayer } from "../src/db";
import { serviceRouteRefusal } from "../src/service-access";
import { agentKey, agentToken, type AgentKey } from "./certificates";
import { entraTenant, isolatedDatabase, startApi, testDatabase } from "./entra-stack";

const audience = "https://api.example.com";

describe.skipIf(!testDatabase)("service identities over HTTP on PostgreSQL", () => {
  let database: Awaited<ReturnType<typeof isolatedDatabase>>;
  let tenant: Awaited<ReturnType<typeof entraTenant>>;
  let api: Awaited<ReturnType<typeof startApi>>;
  let admin: string;
  let adminId: string;
  let member: string;
  let own: string;
  let other: string;
  let otherDecision: string;
  const adminRole = "Subspace.Admin";

  beforeAll(async () => {
    database = await isolatedDatabase("service_identity");
    tenant = await entraTenant();
    api = await startApi(
      database.url,
      {
        ...tenant.env,
        NODE_ENV: "production",
        ENTRA_ADMIN_ROLE: adminRole,
        AGENT_TOKEN_AUDIENCE: audience,
      },
      tenant.fetchRemote,
    );
    admin = await tenant.sign(crypto.randomUUID(), {
      given_name: "Kerensa",
      family_name: "Doble",
      roles: [adminRole],
    });
    member = await tenant.sign(crypto.randomUUID(), { given_name: "Morwen" });
    // On, as tests alone can turn it (service-identity-stack.ts, service-identity-rollout.test.ts).
    await database.client.query("UPDATE service_identity_switch SET enabled = true");
    const me = await api.call("/api/v1/me", admin);
    expect(me.status).toBe(200);
    adminId = ((await me.json()) as { userId: string }).userId;
    expect((await api.call("/api/v1/me", member)).status).toBe(200);
    const fleet = await api.call("/api/v1/fleets", admin, "POST", {
      name: "Fleet alpha",
      slug: "alpha",
      ircHost: "irc.example.com",
      ircPort: 6697,
      ircTls: true,
    });
    expect(fleet.status).toBe(201);
    const project = async (key: string) => {
      const response = await api.call("/api/v1/projects", admin, "POST", { key, name: key });
      expect(response.status).toBe(201);
      return ((await response.json()) as { id: string }).id;
    };
    own = await project("UPD");
    other = await project("OTH");
    const decision = await api.call("/api/v1/decisions", admin, "POST", {
      projectId: other,
      title: "Another project's question",
      decidedOn: "2026-12-21",
      decision: "Not the Engineer's to see.",
    });
    expect(decision.status).toBe(201);
    otherDecision = ((await decision.json()) as { id: string }).id;
  });
  afterAll(async () => {
    await api?.close();
    await database?.drop();
  });

  const enrol = (token: string, key: AgentKey, extra: Record<string, unknown> = {}) =>
    api.call("/api/v1/service-identities", token, "POST", {
      name: "Engineer",
      model: "example-model",
      fleet: "alpha",
      projectId: own,
      certificate: key.certificate,
      ...extra,
    });
  const as = async (key: AgentKey) => agentToken(key, audience);
  /** A GET whose path goes on the wire as written, which `fetch` would normalise. */
  const raw = (path: string, token: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const { hostname, port } = new URL(api.origin);
      const socket = connect(Number(port), hostname, () =>
        socket.write(
          `GET ${path} HTTP/1.1\r\nHost: ${hostname}\r\nAuthorization: Bearer ${token}\r\nConnection: close\r\n\r\n`,
        ),
      );
      let text = "";
      socket.on("data", (chunk) => (text += chunk.toString()));
      socket.on("end", () =>
        resolve({
          status: Number(/^HTTP\/1\.1 (\d{3})/u.exec(text)?.[1] ?? 0),
          body: text.slice(text.indexOf("\r\n\r\n") + 4),
        }),
      );
      socket.on("error", reject);
    });

  test("only an administrator enrols a service identity, in a known fleet and project", async () => {
    const key = agentKey();
    expect((await enrol(member, key)).status).toBe(403);
    expect((await enrol(admin, key, { projectId: crypto.randomUUID() })).status).toBe(404);
    expect((await enrol(admin, key, { fleet: "nowhere" })).status).toBe(404);
    expect((await enrol(admin, key, { rank: "captain" })).status).toBe(400);
    expect((await enrol(admin, key, { assigneeId: crypto.randomUUID() })).status).toBe(400);
  });

  const proposal = (extra: Record<string, unknown> = {}) => ({
    projectId: own,
    title: "Update the fleet to the next release?",
    decidedOn: "2026-12-21",
    decision: "Choose how to update.",
    ...extra,
  });
  const enrolled = async (name: string) => {
    const key = agentKey();
    const response = await enrol(admin, key, { name });
    expect(response.status).toBe(201);
    return { key, ...((await response.json()) as { agentId: string; credentialId: string }) };
  };

  test("a service identity uses its project's decisions and nothing else", async () => {
    const key = agentKey();
    const enrolledResponse = await enrol(admin, key);
    expect(enrolledResponse.status).toBe(201);
    const identity = (await enrolledResponse.json()) as {
      agentId: string;
      credentialId: string;
      fingerprint: string;
      projectId: string;
    };
    expect(identity).toMatchObject({
      fingerprint: key.fingerprint,
      projectId: own,
      assigneeId: adminId,
    });

    const agent = await (await api.call(`/api/v1/agents/${identity.agentId}`, admin)).json();
    expect(agent).toMatchObject({ rank: "crew", fleet: "alpha", ship: null, ircNick: null });
    const credentials = await (
      await api.call(`/api/v1/agents/${identity.agentId}/credentials`, admin)
    ).json();
    expect(credentials.items.map((item: { scopes: string[] }) => item.scopes)).toEqual([
      ["decisions"],
    ]);

    // Create, search and read in its own project, with the administrator as assignee, in the
    // body the Engineer sends.
    const created = await api.call(
      "/api/v1/decisions",
      await as(key),
      "POST",
      proposal({
        tags: ["engineer-0123456789abcdef01234567"],
        status: "proposed",
        assigneeId: adminId,
        madeByType: "agent",
        madeByAgentName: "Engineer",
        madeByAgentRank: "crew",
        madeByAgentModel: "example-model",
        choices: {
          recommendedOptionId: "update",
          options: [
            { id: "update", label: "Update now" },
            { id: "defer", label: "Defer" },
          ],
        },
      }),
    );
    expect([created.status, created.status === 201 ? "" : await created.text()]).toEqual([201, ""]);
    const decision = (await created.json()) as { id: string };
    expect(await (await api.call(`/api/v1/decisions/${decision.id}`, admin)).json()).toMatchObject({
      projectId: own,
      assigneeId: adminId,
      status: "proposed",
      madeByType: "agent",
      madeByAgentName: "Engineer",
      madeByAgentRank: "crew",
    });

    const ids = async (query: string) => {
      const response = await api.call(`/api/v1/decisions${query}`, await as(key));
      expect([query, response.status]).toEqual([query, 200]);
      return (await response.json()).items.map((item: { id: string }) => item.id);
    };
    expect(await ids(`?project=${own}&tag=engineer-0123456789abcdef01234567`)).toEqual([
      decision.id,
    ]);
    // By key as well as by ID; another project's decisions are not there to find.
    expect(await ids("?project=UPD&tag=engineer-0123456789abcdef01234567")).toEqual([decision.id]);
    expect(await ids("")).not.toContain(otherDecision);
    expect(await ids(`?project=${other}`)).toEqual([]);
    expect((await api.call(`/api/v1/decisions/${decision.id}`, await as(key))).status).toBe(200);

    // Comments on its own project's decisions.
    const comment = await api.call(
      `/api/v1/decisions/${decision.id}/comments`,
      await as(key),
      "POST",
      { body: "The pair test passed on both options." },
    );
    expect(comment.status).toBe(201);
    const comments = await api.call(`/api/v1/decisions/${decision.id}/comments`, await as(key));
    expect(comments.status).toBe(200);
    expect((await comments.json()).items).toHaveLength(1);

    // Without an assignee, a proposal goes to the configured one; no one else may be named.
    const unassigned = await api.call("/api/v1/decisions", await as(key), "POST", proposal());
    expect(unassigned.status).toBe(201);
    expect(await unassigned.json()).toMatchObject({ assigneeId: adminId });
    const misassigned = await api.call(
      "/api/v1/decisions",
      await as(key),
      "POST",
      proposal({ assigneeId: identity.agentId }),
    );
    expect(misassigned.status).toBe(400);

    // Another project's decision is missing, exactly as one that does not exist is.
    const missing = await api.call(`/api/v1/decisions/${crypto.randomUUID()}`, await as(key));
    const hidden = await api.call(`/api/v1/decisions/${otherDecision}`, await as(key));
    expect(hidden.status).toBe(404);
    const problemOf = async (response: Response) => {
      const { type, title, status, detail } = await response.json();
      return { type, title, status, detail };
    };
    expect(await problemOf(hidden)).toEqual(await problemOf(missing));
    expect(
      (await api.call(`/api/v1/decisions/${otherDecision}/comments`, await as(key))).status,
    ).toBe(404);
    expect(
      (
        await api.call(`/api/v1/decisions/${otherDecision}/comments`, await as(key), "POST", {
          body: "Refused.",
        })
      ).status,
    ).toBe(404);
    const elsewhere = await api.call(
      "/api/v1/decisions",
      await as(key),
      "POST",
      proposal({ projectId: other }),
    );
    expect(elsewhere.status).toBe(404);

    // Every other route is refused before its handler runs, including spellings that a URL
    // parser and the router might read differently.
    for (const [path, method, body] of [
      ["/api/v1/me", "GET"],
      ["/api/v1/issues", "GET"],
      ["/api/v1/fleets", "GET"],
      ["/api/v1/agents", "GET"],
      ["/api/v1/decisions/counts", "GET"],
      [`/api/v1/decisions/${decision.id}`, "PUT", { title: "Edited" }],
      [`/api/v1/decisions/${decision.id}/status`, "PUT", { status: "accepted" }],
      [`/api/v1/decisions/${decision.id}/revisions`, "GET"],
      ["/api/v1/fleets/alpha/enrolment-tokens", "POST", {}],
      ["/api/v1/service-identities", "POST", {}],
    ] as const) {
      const response = await api.call(path, await as(key), method, body);
      expect([path, response.status]).toEqual([path, 403]);
      expect((await response.json()).detail).toBe(serviceRouteRefusal);
    }
    // The router decides which endpoint a raw path is. Each spelling is refused, or reaches the
    // confined decision search; none reaches the counts, which search every project, or issues.
    for (const path of [
      `/api/v1/decisions/%63ounts?project=${other}`,
      `/api/v1/decisions/count%73?project=${other}`,
      `/api/v1/decisions/counts;?project=${other}`,
      `/api/v1/decisions/counts/?project=${other}`,
      `/api/v1//decisions/counts?project=${other}`,
      `/api/v1/decisions//counts?project=${other}`,
      "/api/v1/decisions/../issues",
      "/api/v1/decisions/%2e%2e/issues",
      "/api/v1/issues;/../decisions",
      "/api/v1/issues/..%2fdecisions",
      "/api/v1/decisions%2f..%2fissues",
      "/api/v1/decisions/",
      "/api/v1//decisions",
    ]) {
      const { status, body } = await raw(path, await as(key));
      if (status < 400) {
        const page = JSON.parse(body) as { items?: { projectId: string }[] };
        expect([path, Array.isArray(page.items)]).toEqual([path, true]);
        expect(page.items!.every((item) => item.projectId === own)).toBe(true);
      } else expect([path, status]).toEqual([path, status === 404 ? 404 : 403]);
    }
  });

  test("a service identity only proposes decisions of its own", async () => {
    const { key } = await enrolled("Engineer-proposals");
    const accepted = await api.call(
      "/api/v1/decisions",
      admin,
      "POST",
      proposal({ status: "accepted" }),
    );
    expect(accepted.status).toBe(201);
    const earlier = (await accepted.json()) as { id: string };
    const issue = await api.call("/api/v1/issues", admin, "POST", {
      projectId: own,
      title: "Release the next version",
      summary: "Linked work.",
    });
    expect(issue.status).toBe(201);
    const issueId = ((await issue.json()) as { id: string }).id;
    const approval = (field: string, approve: string) => ({
      choices: {
        [field]: { issueId, documentId: crypto.randomUUID(), documentRevision: 1 },
        options: [
          { id: approve, label: "Approve" },
          { id: "request-changes", label: "Request changes" },
        ],
        recommendedOptionId: approve,
      },
    });
    for (const [label, extra, status] of [
      ["accepted", { status: "accepted" }, 403],
      ["rejected", { status: "rejected" }, 403],
      ["supersedes", { supersedesId: earlier.id }, 403],
      [
        "a person as maker",
        {
          madeByType: "human",
          madeByUserId: adminId,
          evidenceKind: "meeting",
          evidenceReference: "standup",
        },
        403,
      ],
      ["madeByUserId", { madeByUserId: adminId }, 403],
      ["evidence", { evidenceKind: "meeting", evidenceReference: "standup" }, 403],
      [
        "another agent's name",
        {
          madeByType: "agent",
          madeByAgentName: "Someone",
          madeByAgentRank: "crew",
          madeByAgentModel: "m",
        },
        403,
      ],
      [
        "an officer's rank",
        {
          madeByType: "agent",
          madeByAgentName: "Engineer-proposals",
          madeByAgentRank: "captain",
          madeByAgentModel: "m",
        },
        403,
      ],
      ["issues", { issueIds: [issueId] }, 403],
      ["a primary issue", { primaryIssueId: issueId }, 403],
      ["a chat window", { chatAnswerWindowMinutes: 5 }, 403],
      ["a document approval", approval("documentApproval", "approve-document"), 403],
      ["a design approval", approval("designApproval", "approve-design"), 403],
    ] as const) {
      const response = await api.call("/api/v1/decisions", await as(key), "POST", proposal(extra));
      expect([label, response.status]).toEqual([label, status]);
    }
    const after = await (await api.call(`/api/v1/decisions/${earlier.id}`, admin)).json();
    expect(after.status).toBe("accepted");

    // The Engineer's maker fields name itself, or are left out; either way it is the maker.
    const own_ = await api.call(
      "/api/v1/decisions",
      await as(key),
      "POST",
      proposal({
        madeByType: "agent",
        madeByAgentName: "engineer-PROPOSALS",
        madeByAgentRank: "crew",
        madeByAgentModel: "other-model",
      }),
    );
    expect(own_.status).toBe(201);
    expect(await own_.json()).toMatchObject({
      status: "proposed",
      madeByType: "agent",
      madeByAgentName: "Engineer-proposals",
      madeByAgentModel: "other-model",
    });
  });

  test("a service identity sees no issues, even its project's", async () => {
    const { key } = await enrolled("Engineer-issues");
    const issue = await api.call("/api/v1/issues", admin, "POST", {
      projectId: own,
      title: "Linked to a decision",
      summary: "The decision links it.",
    });
    expect(issue.status).toBe(201);
    const issueId = ((await issue.json()) as { id: string }).id;
    const linked = await api.call(
      "/api/v1/decisions",
      admin,
      "POST",
      proposal({ issueIds: [issueId], assigneeId: adminId }),
    );
    expect(linked.status).toBe(201);
    const decision = (await linked.json()) as { id: string };
    expect(
      (await (await api.call(`/api/v1/decisions/${decision.id}`, admin)).json()).issues.count,
    ).toBe(1);

    const read = await (await api.call(`/api/v1/decisions/${decision.id}`, await as(key))).json();
    expect(read.issues).toEqual({ items: [], count: 0 });
    expect(read.primaryIssueId).toBeNull();
    const listed = await (await api.call(`/api/v1/decisions?project=${own}`, await as(key))).json();
    const item = listed.items.find((entry: { id: string }) => entry.id === decision.id);
    expect(item.issues).toEqual({ items: [], count: 0 });
    const byIssue = await (
      await api.call(`/api/v1/decisions?issue=${issueId}`, await as(key))
    ).json();
    expect(byIssue.items).toEqual([]);
  });

  test("a service identity keeps its rank, fleet and no ship or IRC nick, and only its own key", async () => {
    const { key, agentId } = await enrolled("Engineer-fixed");
    const agent = await (await api.call(`/api/v1/agents/${agentId}`, admin)).json();
    const edit = (change: Record<string, unknown>) =>
      api.call(`/api/v1/agents/${agentId}`, admin, "PUT", {
        name: agent.name,
        rank: agent.rank,
        fleet: agent.fleet,
        defaultModel: agent.defaultModel,
        serviceTokenClientId: agent.serviceTokenClientId,
        ...change,
      });
    for (const change of [
      { rank: "captain", ship: "Vanguard" },
      { rank: "rearAdmiral" },
      { ircNick: "engineer-fixed" },
      { ship: "Vanguard" },
    ]) {
      const response = await edit(change);
      expect([change, response.status]).toEqual([change, 409]);
    }
    const renamed = await edit({ defaultModel: "next-model" });
    expect(renamed.status).toBe(200);
    expect(await renamed.json()).toMatchObject({ rank: "crew", ship: null, ircNick: null });

    // A fleet's enrolment token cannot take it over as an officer with an IRC key.
    const token = await api.call("/api/v1/fleets/alpha/enrolment-tokens", admin, "POST", {});
    expect(token.status).toBe(201);
    const enrolment = await api.call(
      "/api/v1/agents/enrol",
      ((await token.json()) as { token: string }).token,
      "POST",
      {
        name: "Engineer-fixed",
        rank: "captain",
        ship: "Vanguard",
        model: "example-model",
        ircNick: "engineer-fixed",
        certificate: agentKey().certificate,
        scopes: ["api", "irc"],
      },
    );
    expect(enrolment.status).toBe(409);

    // Its keys have the scope decisions alone, and no other agent's may.
    const add = (id: string, scopes: string[]) =>
      api.call(`/api/v1/agents/${id}/credentials`, admin, "POST", {
        certificate: agentKey().certificate,
        scopes,
      });
    expect((await add(agentId, ["api"])).status).toBe(409);
    expect((await add(agentId, ["irc"])).status).toBe(409);
    const rotated = await add(agentId, ["decisions"]);
    expect(rotated.status).toBe(201);
    expect((await api.call("/api/v1/decisions", await as(key))).status).toBe(200);
  });

  test("enrolment refuses an assignee who cannot answer in the project", async () => {
    const response = await enrol(admin, agentKey(), {
      name: "Engineer-assignee",
      assigneeId: crypto.randomUUID(),
    });
    expect(response.status).toBe(400);
  });

  test("revoking its credential or deactivating it ends its access", async () => {
    const revokedKey = agentKey();
    const revoked = (await (
      await enrol(admin, revokedKey, { name: "Engineer-revoked" })
    ).json()) as { agentId: string; credentialId: string };
    expect((await api.call("/api/v1/decisions", await as(revokedKey))).status).toBe(200);
    const revoke = await api.call(
      `/api/v1/agents/${revoked.agentId}/credentials/${revoked.credentialId}`,
      admin,
      "DELETE",
    );
    expect(revoke.status).toBe(200);
    expect((await api.call("/api/v1/decisions", await as(revokedKey))).status).toBe(401);

    const deactivatedKey = agentKey("p256");
    const deactivated = (await (
      await enrol(admin, deactivatedKey, { name: "Engineer-deactivated" })
    ).json()) as { agentId: string };
    expect((await api.call("/api/v1/decisions", await as(deactivatedKey))).status).toBe(200);
    const deactivate = await api.call(
      `/api/v1/agents/${deactivated.agentId}/deactivate`,
      admin,
      "POST",
      {},
    );
    expect(deactivate.status).toBe(200);
    expect((await api.call("/api/v1/decisions", await as(deactivatedKey))).status).toBe(403);
    const agentOf = async () =>
      (await api.call(`/api/v1/agents/${deactivated.agentId}`, admin)).json();
    expect(await agentOf()).toMatchObject({ isActive: false });
    const reactivate = await api.call(
      `/api/v1/agents/${deactivated.agentId}/reactivate`,
      admin,
      "POST",
      {},
    );
    expect(reactivate.status).toBe(200);
    expect(await agentOf()).toMatchObject({ isActive: true });
    expect((await api.call("/api/v1/decisions", await as(deactivatedKey))).status).toBe(200);
  });

  const withDb = <A, E>(work: (db: EffectPgDatabase) => Effect.Effect<A, E>) =>
    Effect.runPromise(
      Effect.flatMap(Database, work).pipe(Effect.provide(databaseLayer(database.url, 2))),
    );

  test("switch readings cannot escape their transaction or nest in an existing one", async () => {
    const { rows } = await database.client.query("SELECT organisation_id FROM users WHERE id=$1", [
      adminId,
    ]);
    const id = rows[0].organisation_id as string;
    await withDb((db) =>
      Effect.gen(function* () {
        const reading = yield* serviceGuardedTransaction(db, id, (value, tx) =>
          Effect.gen(function* () {
            yield* value.require();
            const nested = yield* Effect.exit(serviceGuardedTransaction(tx, id, () => Effect.void));
            expect(Exit.isFailure(nested)).toBe(true);
            expect(Exit.isFailure(yield* Effect.exit(value.mark(db, adminId)))).toBe(true);
            return value;
          }),
        );
        expect(Exit.isFailure(yield* Effect.exit(reading.require()))).toBe(true);
      }),
    );
  });

  test("disable fails if the switch is still missing after repair", async () => {
    await withDb((db) =>
      Effect.gen(function* () {
        const store = serviceSwitchStorePostgres(db);
        const result = yield* Effect.exit(
          disableServiceIdentities(
            {
              ...store,
              repairRow: () => Effect.succeed(false),
              lockSwitch: () => Effect.succeed(undefined),
            },
            new Date(),
          ),
        );
        expect(Exit.isFailure(result)).toBe(true);
      }),
    );
  });

  test("the agent listener never resolves a service identity", async () => {
    const { agentId } = await enrolled("Engineer-listener");
    const { rows } = await database.client.query(
      "SELECT o.provider, o.external_id FROM organisations o JOIN users u ON u.organisation_id = o.id WHERE u.id = $1",
      [agentId],
    );
    const listener = {
      provider: rows[0].provider,
      externalOrganisation: rows[0].external_id,
    } as AgentListener;
    expect(await withDb((db) => agentLookup(db, listener, "Engineer-listener"))).toEqual([]);
  });

  test("enrolment and its key are audited", async () => {
    const { agentId, credentialId } = await enrolled("Engineer-audited");
    const { rows } = await database.client.query(
      "SELECT action, entity_id FROM audit_logs WHERE entity_id IN ($1, $2) ORDER BY occurred_at",
      [agentId, credentialId],
    );
    expect(rows).toEqual([
      { action: "serviceAgentEnrolled", entity_id: agentId },
      { action: "agentCredentialAdded", entity_id: credentialId },
    ]);
  });

  test("it mentions no one and reads no approval target, even of a moved issue", async () => {
    const { key } = await enrolled("Engineer-quiet");
    const created = await api.call("/api/v1/decisions", await as(key), "POST", proposal());
    const decision = (await created.json()) as { id: string };
    const mention = await api.call(
      `/api/v1/decisions/${decision.id}/comments`,
      await as(key),
      "POST",
      {
        body: `Over to @[Kerensa](member:${adminId}).`,
      },
    );
    expect(mention.status).toBe(403);

    const issue = await api.call("/api/v1/issues", admin, "POST", {
      projectId: own,
      title: "Document under review",
      summary: "Its document needs approval.",
    });
    const issueId = ((await issue.json()) as { id: string }).id;
    const approval = await api.call("/api/v1/decisions", admin, "POST", proposal());
    const approvalId = ((await approval.json()) as { id: string }).id;
    await database.client.query("UPDATE project_decisions SET choices = $2 WHERE id = $1", [
      approvalId,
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
    ]);
    // The issue moves to another project, as the move route moves it.
    const moved = await (await api.call(`/api/v1/issues/${issueId}`, admin)).json();
    const args = { destinationProjectId: other, version: moved.version };
    const preview = await api.call(`/api/v1/issues/${issueId}/move-preview`, admin, "POST", args);
    expect(preview.status).toBe(200);
    const move = await api.call(`/api/v1/issues/${issueId}/move`, admin, "POST", {
      ...args,
      token: ((await preview.json()) as { token: string }).token,
    });
    expect(move.status).toBe(200);
    const read = await (await api.call(`/api/v1/decisions/${approvalId}`, await as(key))).json();
    expect(read.choices).toBeNull();
    expect(JSON.stringify(read)).not.toContain(issueId);
    const listed = await (await api.call(`/api/v1/decisions?project=${own}`, await as(key))).json();
    const item = listed.items.find((entry: { id: string }) => entry.id === approvalId);
    expect(item.choices ?? null).toBeNull();
    expect(JSON.stringify(item)).not.toContain(issueId);
    expect(
      (await (await api.call(`/api/v1/decisions/${approvalId}`, admin)).json()).choices,
    ).not.toBeNull();
  });

  test("its proposals fall back to the enrolling administrator, or are refused clearly", async () => {
    const person = async (given_name: string, roles: string[] = []) => {
      const token = await tenant.sign(crypto.randomUUID(), { given_name, roles });
      const me = await api.call("/api/v1/me", token);
      return { token, id: ((await me.json()) as { userId: string }).userId };
    };
    const deactivate = (id: string) =>
      database.client.query("UPDATE users SET active = false WHERE id = $1", [id]);

    const leaving = await person("Tamsin");
    const { key } = await enrolled("Engineer-fallback-a");
    const rekeyed = agentKey();
    const second = await enrol(admin, rekeyed, {
      name: "Engineer-fallback-b",
      assigneeId: leaving.id,
    });
    expect(second.status).toBe(201);
    await deactivate(leaving.id);
    const fallback = await api.call("/api/v1/decisions", await as(rekeyed), "POST", proposal());
    expect(fallback.status).toBe(201);
    expect(await fallback.json()).toMatchObject({ assigneeId: adminId });
    expect((await api.call("/api/v1/decisions", await as(key), "POST", proposal())).status).toBe(
      201,
    );

    const otherAdmin = await person("Jenifer", [adminRole]);
    const gone = await person("Locryn");
    const stranded = agentKey();
    expect(
      (await enrol(otherAdmin.token, stranded, { name: "Engineer-stranded", assigneeId: gone.id }))
        .status,
    ).toBe(201);
    await deactivate(gone.id);
    await deactivate(otherAdmin.id);
    const refused = await api.call("/api/v1/decisions", await as(stranded), "POST", proposal());
    expect(refused.status).toBe(409);
    expect((await refused.json()).detail).toContain("enrol it again");
  });
});
