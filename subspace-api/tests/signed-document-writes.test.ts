import { expect, test } from "bun:test";
import { agentKey, agentToken, type AgentKey } from "./certificates";
import { entraTenant, isolatedDatabase, startApi, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

const audience = "https://api.example.com";

async function signedDocumentWrites(
  databaseUrl: string | undefined,
  databaseEnv: Record<string, string>,
) {
  const tenant = await entraTenant();
  const adminRole = "Subspace.Admin";
  const env = {
    ...tenant.env,
    ...databaseEnv,
    ENTRA_ADMIN_ROLE: adminRole,
    AGENT_TOKEN_AUDIENCE: audience,
  };
  const admin = await tenant.sign(crypto.randomUUID(), { roles: [adminRole] });
  const api = await startApi(databaseUrl, env, tenant.fetchRemote);
  const register = async (name: string, rank: string, key: AgentKey, ship?: string) => {
    const response = await api.call("/api/v1/agents", admin, "POST", {
      name,
      rank,
      fleet: "documents",
      ship,
      defaultModel: "example-model",
      serviceTokenClientId: crypto.randomUUID(),
    });
    expect(response.status).toBe(201);
    const { userId } = (await response.json()) as { userId: string };
    const credential = await api.call(`/api/v1/agents/${userId}/credentials`, admin, "POST", {
      certificate: key.certificate,
      scopes: ["api"],
    });
    expect(credential.status).toBe(201);
  };
  const admiralKey = agentKey("p256");
  const captainKey = agentKey("ed25519");
  const mcp = async (key: AgentKey, name: string, args: object) =>
    api.call("/mcp", await agentToken(key, audience), "POST", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    });
  let documentPath: string;
  let draftPath: string;
  try {
    const fleet = await api.call("/api/v1/fleets", admin, "POST", {
      name: "Example fleet",
      slug: "documents",
      ircHost: "irc.example.com",
      ircPort: 6697,
      ircTls: true,
    });
    expect(fleet.status).toBe(201);
    const { id: fleetId } = (await fleet.json()) as { id: string };
    const ship = await api.call(`/api/v1/fleets/${fleetId}/ships`, admin, "POST", {
      name: "Signed test ship",
      channel: "#signed-test",
    });
    expect(ship.status).toBe(201);
    await register("Document-admiral", "rearAdmiral", admiralKey);
    await register("Document-delegate", "captain", captainKey, "Signed test ship");
    const project = await api.call("/api/v1/projects", admin, "POST", {
      name: "Signed documents",
      key: "SDOC",
    });
    expect(project.status).toBe(201);
    const { id: projectId } = (await project.json()) as { id: string };
    const issue = await api.call("/api/v1/issues", admin, "POST", {
      projectId,
      title: "Keep one document revision trail",
      summary: "Verify the signed fleet document boundary.",
    });
    expect(issue.status).toBe(201);
    const { id: issueId } = (await issue.json()) as { id: string };
    const created = await api.call(
      `/api/v1/issues/${issueId}/documents`,
      await agentToken(captainKey, audience),
      "POST",
      { type: "general", title: "Runbook", content: "First revision" },
    );
    expect(created.status).toBe(201);
    const { reference, id } = (await created.json()) as { reference: string; id: string };
    draftPath = `/api/v1/projects/${projectId}/document-drafts/issue/${id}`;
    documentPath = `/api/v1/documents/${reference}`;
    const updateIssueDocument = async (key: AgentKey, input: object) => {
      const path = `/api/v1/issues/${issueId}/issue-documents/${id}`;
      return (await api.call(path, await agentToken(key, audience), "PUT", input)).status;
    };
    for (const input of [
      { version: 1, body: "Updated runbook" },
      { version: 1, archived: true },
      { version: 9, archived: true },
    ])
      expect(await updateIssueDocument(captainKey, input)).toBe(403);
    const change = { baseRevision: 1, content: "Updated runbook" };
    const denied = await api.call(
      documentPath,
      await agentToken(captainKey, audience),
      "PUT",
      change,
    );
    expect(denied.status).toBe(403);
    const refusedDraft = await api.call(draftPath, await agentToken(captainKey, audience), "PUT", {
      ...change,
      title: "Runbook",
    });
    expect(refusedDraft.status).toBe(403);
    const deniedMcp = await mcp(captainKey, "subspace_update_document", {
      document: reference,
      ...change,
    });
    expect((await deniedMcp.json()).result.isError).toBe(true);
    for (const action of ["archive", "unarchive"]) {
      const refused = await api.call(
        `${documentPath}/${action}`,
        await agentToken(captainKey, audience),
        "POST",
      );
      expect(refused.status).toBe(403);
    }
    const edited = await mcp(admiralKey, "subspace_update_document", {
      document: reference,
      ...change,
    });
    expect(edited.status).toBe(200);
    expect((await edited.json()).result.isError).not.toBe(true);
    const savedDraft = await api.call(draftPath, await agentToken(admiralKey, audience), "PUT", {
      baseRevision: 2,
      title: "Runbook",
      content: "An officer's private draft",
    });
    expect(savedDraft.status).toBe(200);
    const { draft } = (await savedDraft.json()) as { draft: { token: string } };
    const discardedDraft = await api.call(
      `${draftPath}/discard`,
      await agentToken(admiralKey, audience),
      "POST",
      {
        token: draft.token,
      },
    );
    expect(discardedDraft.status).toBe(200);
    for (const action of ["subspace_archive_document", "subspace_unarchive_document"]) {
      const changed = await mcp(admiralKey, action, { document: reference });
      expect(changed.status).toBe(200);
      expect((await changed.json()).result.isError).not.toBe(true);
    }
    expect(await updateIssueDocument(admiralKey, { version: 4, archived: true })).toBe(200);
    expect(await updateIssueDocument(admiralKey, { version: 5, archived: false })).toBe(200);
  } finally {
    await api.close();
  }

  const compatibility = await startApi(
    databaseUrl,
    { ...env, REAR_ADMIRAL_DOCUMENT_WRITES: "false" },
    tenant.fetchRemote,
  );
  try {
    const override = await compatibility.call(
      documentPath,
      await agentToken(captainKey, audience),
      "PUT",
      { baseRevision: 2, content: "Compatible captain revision" },
    );
    expect(override.status).toBe(200);
    const draft = await compatibility.call(draftPath, await agentToken(captainKey, audience));
    expect(draft.status).toBe(200);
    expect(await draft.json()).toEqual({ latestRevision: 3, draft: null });
  } finally {
    await compatibility.close();
  }
}

test.skipIf(!testDatabase)("signed document writes on PostgreSQL", async () => {
  const database = await isolatedDatabase("signed_document_writes");
  try {
    await signedDocumentWrites(database.url, {});
  } finally {
    await database.drop();
  }
});

test("signed document writes on SQLite", async () => {
  const database = await isolatedSqliteDatabase();
  try {
    await signedDocumentWrites(undefined, {
      DATABASE_BACKEND: "sqlite",
      SQLITE_DATABASE_PATH: database.path,
    });
  } finally {
    await database.drop();
  }
});
