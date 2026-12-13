import { Database as Sqlite } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, mock, spyOn, test } from "bun:test";
import { Effect } from "effect";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database, databaseLayer } from "../src/db";
import { openSqlite } from "../src/db/sqlite";
import { type IssueEvidence, issueEvidenceImageMaximum } from "../src/issue-evidence-model";
import { maxImageBytes } from "../src/media";
import type { Attachment, ChatUpload } from "../src/media-contract";
import type { ProjectEvidence } from "../src/project-evidence-model";
import type { ProjectState } from "../src/projects";
import { Storage, storage } from "../src/storage";
import { purgeUploadsPostgres } from "../src/stores/upload-cleanup/postgres";
import { purgeUploadsSqlite } from "../src/stores/upload-cleanup/sqlite";
import { isolatedDatabase, startApi, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

type Evidence = typeof IssueEvidence.Type;
type Page<T> = { items: T[]; nextCursor: string | null };
type Issue = { id: string; identifier: string };
type Activity = { kind: string; data: { evidenceId?: string } };
type Reservation = { evidence_id: string | null; state: string; purged: boolean | number };
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const organisation = "example-evidence";

async function fixture(engine: "sqlite" | "postgres") {
  const db =
    engine === "sqlite" ? await isolatedSqliteDatabase() : await isolatedDatabase("mcp_evidence");
  const directory = await mkdtemp(join(tmpdir(), "mcp-evidence-"));
  const store = storage({ STORAGE_PATH: directory });
  const drop = async () => {
    await db.drop();
    await rm(directory, { recursive: true, force: true });
  };
  try {
    const api = await startApi(
      "url" in db ? db.url : undefined,
      {
        AUTH_PROVIDERS: "dev",
        ENABLE_DEV_AUTH: "true",
        ...("path" in db && { DATABASE_BACKEND: "sqlite", SQLITE_DATABASE_PATH: db.path }),
      },
      undefined,
      store,
      crypto.getRandomValues(new Uint8Array(32)),
    );
    return {
      ...api,
      store,
      blobNames: async () => (await readdir(directory)).sort(),
      async rows<T extends Record<string, unknown>>(statement: string, issueId: string) {
        if ("url" in db) return (await db.client.query<T>(statement, [issueId])).rows;
        using client = new Sqlite(db.path, { readonly: true });
        return client.query<T, { $1: string }>(statement).all({ $1: issueId });
      },
      async execute(statement: string, ...params: (number | string)[]) {
        if ("url" in db) {
          await db.client.query(statement, params);
          return;
        }
        using client = new Sqlite(db.path);
        if (!params.length) {
          client.exec(statement);
          return;
        }
        client
          .query(statement)
          .run(Object.fromEntries(params.map((value, i) => [`$${i + 1}`, value])));
      },
      async trackIssueTouches() {
        const table = "CREATE TABLE evidence_test_touches (issue_id text NOT NULL);";
        const insert = "INSERT INTO evidence_test_touches VALUES (NEW.id);";
        if ("url" in db) {
          await db.client.query(`
            ${table}
            CREATE FUNCTION log_evidence_test_touch() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN ${insert} RETURN NEW; END; $$;
            CREATE TRIGGER evidence_test_touch AFTER UPDATE OF last_activity_at ON issues
              FOR EACH ROW EXECUTE FUNCTION log_evidence_test_touch();
          `);
        } else {
          using client = new Sqlite(db.path);
          client.exec(`
            ${table}
            CREATE TRIGGER evidence_test_touch AFTER UPDATE OF last_activity_at ON issues
              BEGIN ${insert} END;
          `);
        }
      },
      purge() {
        const sweep: Effect.Effect<void, unknown, Storage> =
          "url" in db
            ? Effect.flatMap(Database, purgeUploadsPostgres).pipe(
                Effect.provide(databaseLayer(db.url, 2)),
              )
            : Effect.scoped(Effect.flatMap(openSqlite(db.path), purgeUploadsSqlite));
        return Effect.runPromise(sweep.pipe(Effect.provideService(Storage, store)));
      },
      async close() {
        try {
          await api.close();
        } finally {
          await drop();
        }
      },
    };
  } catch (error) {
    await drop();
    throw error;
  }
}

for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !testDatabase)(`MCP issue evidence on ${engine}`, () => {
    let api: Awaited<ReturnType<typeof fixture>>;
    let admin: string;
    let person: string;
    let captain: string;
    let crew: string;
    let outsider: string;
    let projectId: string;
    let completedId: string;

    async function json<T>(response: Response, status: number): Promise<T> {
      const body = await response.text();
      expect(response.status, body).toBe(status);
      return JSON.parse(body) as T;
    }

    const request = <T>(
      path: string,
      status = 200,
      method = "GET",
      data?: unknown,
      token = admin,
    ) =>
      api.call(`/api/v1${path}`, token, method, data).then((response) => json<T>(response, status));

    const rpc = <T>(method: string, params = {}, token = person) =>
      api
        .call(
          "/mcp",
          token,
          "POST",
          { jsonrpc: "2.0", id: 1, method, params },
          {
            Accept: "application/json, text/event-stream",
            "MCP-Protocol-Version": "2025-11-25",
          },
        )
        .then((response) => json<{ result: T }>(response, 200));

    const tool = async <T>(name: string, args: object, token = person) =>
      (
        await rpc<{ isError: boolean; structuredContent: T; content: unknown[] }>(
          "tools/call",
          { name: `subspace_${name}`, arguments: args },
          token,
        )
      ).result;

    async function value<T>(name: string, args: object, token = person) {
      const result = await tool<T>(name, args, token);
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      return result.structuredContent;
    }

    async function refusal(name: string, args: object, status: number, token = person) {
      const result = await tool<{ status: number; detail: string; currentVersion?: number }>(
        name,
        args,
        token,
      );
      expect(result.isError).toBe(true);
      expect(result.structuredContent.status).toBe(status);
      return result.structuredContent;
    }

    const signIn = async (email: string, org = organisation) =>
      (
        await request<{ accessToken: string }>("/auth/dev/token", 200, "POST", {
          email,
          organisation: org,
        })
      ).accessToken;

    const createIssue = (title: string, stateId?: string) =>
      request<Issue>("/issues", 201, "POST", {
        projectId,
        title,
        summary: "Example work",
        stateId,
      });
    const add = (issue: string, title: string, fields: object = {}, token = person) =>
      value<Evidence>("add_issue_evidence", { issue, title, ...fields }, token);
    const list = (issue: string, token = person) =>
      value<Page<Evidence>>("list_issue_evidence", { issue }, token);
    const activity = async (id: string) =>
      (await request<Page<Activity>>(`/issues/${id}/activity`)).items;
    const reservations = (id: string) =>
      api.rows<Reservation>(
        "SELECT evidence_id, state, purged_at IS NOT NULL AS purged FROM uploads WHERE issue_id = $1 AND kind = 'evidence'",
        id,
      );
    const stage = (
      token = person,
      fileName = "preview.png",
      contentType = "image/png",
      base64 = png,
    ) =>
      request<typeof ChatUpload.Type>(
        "/chat/uploads",
        201,
        "POST",
        {
          uploadId: crypto.randomUUID(),
          fileName,
          contentType,
          base64,
        },
        token,
      );

    beforeAll(async () => {
      api = await fixture(engine);
      admin = await signIn("owner@example.test");
      person = await signIn("contributor@example.test");
      outsider = await signIn("owner@example.test", "outside-evidence");
      for (const rank of ["captain", "crew"] as const) {
        await request("/agents", 201, "POST", {
          name: `Example-${rank}`,
          rank,
          fleet: "example-fleet",
          ship: "Example ship",
          defaultModel: "example-model",
          serviceTokenClientId: `${rank}@example.test`,
        });
      }
      captain = await signIn("captain@example.test");
      crew = await signIn("crew@example.test");
      projectId = (
        await request<{ id: string }>("/projects", 201, "POST", {
          key: "EVC",
          name: "Example evidence",
        })
      ).id;
      const states = await request<Page<typeof ProjectState.Type>>("/projects/EVC/workflow-states");
      completedId = states.items.find(({ type }) => type === "completed")!.id;
    }, 60_000);

    afterEach(() => mock.restore());
    afterAll(async () => api?.close());

    test("advertises all five tools to a captain and gives the evidence instruction", async () => {
      const { result } = await rpc<{ tools: { name: string; annotations: object }[] }>(
        "tools/list",
        {},
        captain,
      );
      const hints = new Map(result.tools.map(({ name, annotations }) => [name, annotations]));
      for (const [name, readOnlyHint] of [
        ["subspace_list_issue_evidence", true],
        ["subspace_add_issue_evidence", false],
        ["subspace_update_issue_evidence", false],
        ["subspace_remove_issue_evidence", false],
        ["subspace_list_project_evidence", true],
      ] as const) {
        expect(hints.get(name)).toMatchObject({ readOnlyHint });
      }
      const hello = await rpc<{ instructions: string }>("initialize", {}, captain);
      expect(hello.result.instructions).toContain("with screenshots for UI changes");
    });

    test("adds, lists, edits and removes with REST validation, version checks and shape", async () => {
      const { identifier: issue, id } = await createIssue("Check the exit button");
      const note = "**On behalf of Rowan (Example 1):** The exit button closes the panel.";
      const fields = { note, pullRequestUrl: "https://example.com/pull/42", commitSha: "ABCDEF0" };
      await refusal(
        "add_issue_evidence",
        { issue, title: "Check", pullRequestUrl: "http://example.com" },
        400,
      );
      const entry = await add(issue, "  Exit button  ", fields);
      const target = { issue: id, evidenceId: entry.id };
      expect(entry).toMatchObject({
        ...fields,
        title: "Exit button",
        issueId: id,
        commitSha: "abcdef0",
        source: "mcp",
        canEdit: true,
      });
      const listing = await list(id);
      expect(listing).toEqual({ items: [entry], nextCursor: null });
      expect(listing).toEqual(
        await request(`/issues/${id}/evidence`, 200, "GET", undefined, person),
      );
      const updated = await value<Evidence>("update_issue_evidence", {
        ...target,
        version: entry.version,
        note: null,
      });
      expect(updated).toMatchObject({ note: null, version: entry.version + 1 });
      expect(
        await refusal(
          "update_issue_evidence",
          { ...target, version: entry.version, note: "Stale" },
          409,
        ),
      ).toMatchObject({ currentVersion: updated.version });
      await refusal("remove_issue_evidence", { ...target, version: entry.version }, 409);
      await value("remove_issue_evidence", { ...target, version: updated.version });
      expect((await list(issue)).items).toEqual([]);
    });

    test("uses the registered agent's ownership and a local agent's human write access", async () => {
      const { identifier: issue } = await createIssue("Check author permissions");
      const humanEntry = await add(issue, "Local verification", {
        note: "**On behalf of Rowan (Example 1):** Verified.",
      });
      const fleetEntry = await add(issue, "Fleet verification", {}, captain);
      const human = { issue, evidenceId: humanEntry.id, version: humanEntry.version };
      const fleet = { issue, evidenceId: fleetEntry.id, version: fleetEntry.version };
      const upload = await stage(captain);
      expect((await list(issue, captain)).items).toEqual(
        expect.arrayContaining([
          { ...humanEntry, canEdit: false },
          { ...fleetEntry, canEdit: true },
        ]),
      );
      await refusal("update_issue_evidence", { ...human, title: "Unauthorised" }, 403, captain);
      await refusal(
        "update_issue_evidence",
        { ...human, addUploads: [upload.reference] },
        403,
        captain,
      );
      await refusal("remove_issue_evidence", human, 403, captain);
      const own = await value<Evidence>(
        "update_issue_evidence",
        { ...fleet, title: "Captain's own edit" },
        captain,
      );
      expect((await list(issue)).items.every(({ canEdit }) => canEdit)).toBe(true);
      const humanEdit = await value<Evidence>("update_issue_evidence", {
        ...fleet,
        version: own.version,
        note: "**On behalf of Rowan (Example 1):** Rechecked.",
      });
      expect(humanEdit.updatedBy).toEqual(humanEntry.createdBy);
      await value("remove_issue_evidence", { ...fleet, version: humanEdit.version });
      expect((await list(issue)).items).toEqual([humanEntry]);
      await refusal("list_issue_evidence", { issue }, 404, outsider);
    });

    test("attributes relayed crew on entry writes and uses the comment relay refusal", async () => {
      const { identifier: issue, id } = await createIssue("Check crew provenance");
      const relayedCrew = { name: "Example runner", model: "Example 1" };
      const fields = { issue, title: "Crew verification", relayedCrew };
      expect(await refusal("add_issue_evidence", fields, 400, crew)).toEqual(
        await refusal(
          "create_comment",
          { issue, body: "Crew verification", relayedCrew },
          400,
          crew,
        ),
      );
      await refusal("add_issue_evidence", fields, 400);
      const entry = await add(issue, fields.title, { relayedCrew }, captain);
      expect(entry.relayedCrew).toEqual(relayedCrew);
      const updated = await value<Evidence>(
        "update_issue_evidence",
        {
          issue,
          evidenceId: entry.id,
          version: entry.version,
          title: "Crew update",
          relayedCrew,
        },
        captain,
      );
      await value(
        "remove_issue_evidence",
        {
          issue,
          evidenceId: entry.id,
          version: updated.version,
          relayedCrew,
        },
        captain,
      );
      const activity = await request<Page<{ kind: string }>>(`/issues/${id}/activity`);
      for (const kind of ["evidence.added", "evidence.edited", "evidence.removed"]) {
        expect(activity.items.find((item) => item.kind === kind)).toMatchObject({
          kind,
          actor: { userId: entry.createdBy.userId },
          data: { evidenceId: entry.id, relayedCrew },
        });
      }
    });

    test("copies a captain's staged upload, serves evidence and attachment images only as their own kind", async () => {
      const { identifier: issue, id } = await createIssue("Verify screenshot separation");
      const upload = await stage(captain);
      const second = await stage(captain, "second.png");
      const entry = await add(
        issue,
        "Test screenshot",
        {
          uploads: [upload.reference, second.reference],
        },
        captain,
      );
      expect(entry.media.map(({ fileName }) => fileName)).toEqual([
        upload.fileName,
        second.fileName,
      ]);
      expect((await activity(id)).filter(({ kind }) => kind.startsWith("evidence."))).toEqual([
        expect.objectContaining({ kind: "evidence.added", data: { evidenceId: entry.id } }),
      ]);
      const screenshot = entry.media[0]!;
      expect(screenshot).toMatchObject({ fileName: upload.fileName, sha256: upload.sha256 });

      expect(await value("get_chat_upload", { reference: upload.reference }, captain)).toEqual(
        upload,
      );
      const original = await api.call(upload.url, captain);
      expect(original.status).toBe(200);
      expect(Buffer.from(await original.arrayBuffer()).toString("base64")).toBe(png);
      expect(
        (await value<Page<typeof Attachment.Type>>("list_attachments", { issue })).items,
      ).toEqual([]);
      await refusal(
        "share_attachment",
        { mediaId: screenshot.id, uploadId: crypto.randomUUID() },
        404,
      );
      await refusal("view_image", { kind: "attachment", reference: screenshot.id }, 404);
      await refusal("view_image", { kind: "evidence", reference: screenshot.id }, 404, outsider);
      const image = { type: "image", mimeType: "image/png", data: png };
      expect(
        await tool("view_image", { kind: "evidence", reference: screenshot.id }),
      ).toMatchObject({
        isError: false,
        content: [image],
      });
      const attachment = await value<typeof Attachment.Type>("attach_chat_upload", {
        issue,
        reference: upload.reference,
      });
      expect(
        await tool("view_image", { kind: "attachment", reference: attachment.mediaId }),
      ).toMatchObject({
        isError: false,
        content: [image],
      });
      await refusal("view_image", { kind: "evidence", reference: attachment.mediaId }, 404);
      expect((await list(issue, captain)).items[0]?.media).toEqual(entry.media);
    });

    test("a failed second copy leaves no new entry, activity or blob", async () => {
      const { identifier: issue, id } = await createIssue("Check failed upload cleanup");
      const { reference } = await stage();
      const before = await activity(id);
      const blobs = await api.blobNames();
      const put = api.store.put;
      let copies = 0;
      let during: { entries: Evidence[]; activity: Activity[] } | undefined;
      const writes = spyOn(api.store, "put").mockImplementation(async (key, bytes, deadline) => {
        if (++copies === 2) {
          during = { entries: (await list(issue)).items, activity: await activity(id) };
          return "refused";
        }
        return put(key, bytes, deadline);
      });

      const result = await tool("add_issue_evidence", {
        issue,
        title: "Incomplete entry",
        uploads: [reference, reference],
      });
      expect(result.isError).toBe(true);
      expect(copies).toBe(2);
      expect(during).toEqual({ entries: [], activity: before });
      expect(await api.rows("SELECT id FROM issue_evidence WHERE issue_id = $1", id)).toEqual([]);
      expect(await reservations(id)).toEqual(
        Array(2).fill(
          expect.objectContaining({
            state: "deleted",
            evidence_id: null,
            purged: engine === "sqlite" ? 1 : true,
          }),
        ),
      );
      expect((await list(issue)).items).toEqual([]);
      expect(await activity(id)).toEqual(before);
      expect(await api.blobNames()).toEqual(blobs);
      const deleteBlob = spyOn(api.store, "delete");
      await api.purge();
      for (const [key] of writes.mock.calls) expect(deleteBlob).not.toHaveBeenCalledWith(key);
    });

    test.each([1, 2])("rechecks screenshot source access after copy %d", async (revokeAfter) => {
      const me = (token: string) =>
        request<{ userId: string }>("/me", 200, "GET", undefined, token);
      const [owner, caller] = await Promise.all([me(admin), me(person)]);
      const [org] = await api.rows<{ organisation_id: string }>(
        "SELECT organisation_id FROM users WHERE id = $1",
        owner.userId,
      );
      const organisationId = org!.organisation_id;
      const sourceInitiative = crypto.randomUUID();
      const destinationInitiative = crypto.randomUUID();
      for (const id of [sourceInitiative, destinationInitiative]) {
        await api.execute(
          "INSERT INTO initiatives (id, organisation_id, owner_id, name) VALUES ($1, $2, $3, $4)",
          id,
          organisationId,
          owner.userId,
          `Example initiative ${id}`,
        );
        await api.execute(
          "INSERT INTO initiative_memberships (organisation_id, initiative_id, user_id, role) VALUES ($1, $2, $3, 'contributor')",
          organisationId,
          id,
          caller.userId,
        );
      }
      const makeIssue = async (initiativeId: string, key: string) => {
        const { id } = await request<{ id: string }>("/projects", 201, "POST", {
          key,
          name: "Example test project",
          initiativeId,
        });
        return request<Issue>("/issues", 201, "POST", {
          projectId: id,
          title: "Work",
          summary: "Example work",
        });
      };
      const source = await makeIssue(sourceInitiative, revokeAfter === 1 ? "SRB" : "SRP");
      const target = await makeIssue(destinationInitiative, revokeAfter === 1 ? "DTB" : "DTP");
      const first = await stage();
      const second = await stage();
      for (const { id } of [first, second])
        await api.execute(
          "UPDATE uploads SET source_issue_id = $1, chat_source_verified = true WHERE client_id = $2",
          source.id,
          id,
        );

      const sourceEvidence = await add(source.identifier, "Source record", {
        uploads: [first.reference],
      });
      const blobs = await api.blobNames();
      const put = api.store.put;
      let copies = 0;
      const reads = spyOn(api.store, "get");
      spyOn(api.store, "put").mockImplementation(async (...args) => {
        const result = await put(...args);
        if (++copies === revokeAfter)
          await api.execute(
            "DELETE FROM initiative_memberships WHERE initiative_id = $1 AND user_id = $2",
            sourceInitiative,
            caller.userId,
          );
        return result;
      });
      await api.execute(
        "UPDATE organisations SET initiative_access_mode = 'scoped' WHERE id = $1",
        organisationId,
      );
      try {
        await refusal(
          "add_issue_evidence",
          {
            issue: target.identifier,
            title: "Access changed",
            uploads: [first.reference, second.reference],
          },
          404,
        );
        expect(reads).toHaveBeenCalledTimes(revokeAfter);
        expect((await list(target.identifier)).items).toEqual([]);
        expect(await api.blobNames()).toEqual(blobs);
        const inaccessible = await refusal(
          "view_image",
          {
            kind: "evidence",
            reference: sourceEvidence.media[0]!.id,
          },
          404,
        );
        const missing = await refusal(
          "view_image",
          {
            kind: "evidence",
            reference: crypto.randomUUID(),
          },
          404,
        );
        expect(inaccessible).toEqual(missing);
      } finally {
        await api.execute(
          "UPDATE organisations SET initiative_access_mode = 'organisation' WHERE id = $1",
          organisationId,
        );
      }
    });

    test("reclaims every expired reservation in a keyed edit before counting capacity", async () => {
      const { identifier: issue, id } = await createIssue("Capacity after an expired batch");
      const { reference } = await stage();
      const entry = await add(issue, "Proof");
      const modify = {
        issue,
        evidenceId: entry.id,
        version: entry.version,
        idempotencyKey: "edit:batch",
        addUploads: Array(issueEvidenceImageMaximum).fill(reference),
      };
      const put = api.store.put;
      let replacement: Evidence | undefined;
      spyOn(api.store, "put").mockImplementationOnce(async (...args) => {
        await api.execute(
          "UPDATE uploads SET write_lease_until = $1 WHERE issue_id = $2 AND state = 'pending'",
          engine === "sqlite" ? 1 : "2000-01-01T00:00:00Z",
          id,
        );
        replacement = await value<Evidence>("update_issue_evidence", modify);
        return put(...args);
      });
      await refusal("update_issue_evidence", modify, 409);
      expect(replacement?.media).toHaveLength(issueEvidenceImageMaximum);
      const saved = await reservations(id);
      expect(saved.filter(({ state }) => state === "ready")).toHaveLength(
        issueEvidenceImageMaximum,
      );
      expect(saved.filter(({ state }) => state === "deleted")).toHaveLength(
        issueEvidenceImageMaximum,
      );
      expect(await value<Evidence>("update_issue_evidence", modify)).toEqual(replacement!);
    });

    test("separates REST image keys from MCP edit keys and imports historical edits", async () => {
      const { identifier: issue } = await createIssue("Independent screenshot retries");
      const { reference } = await stage();
      const entry = await add(issue, "Proof");
      const key = "scope:repeat";
      const postImage = async () => {
        const form = new FormData();
        form.set(
          "file",
          new File([Buffer.from(png, "base64")], "before.png", { type: "image/png" }),
        );
        form.set("idempotencyKey", key);
        return json<{ id: string }>(
          await fetch(`${api.origin}/api/v1/issues/${issue}/evidence/${entry.id}/images`, {
            method: "POST",
            headers: { Authorization: `Bearer ${person}` },
            body: form,
          }),
          201,
        );
      };
      const rest = await postImage();
      const edit = { issue, evidenceId: entry.id, version: entry.version, addUploads: [reference] };
      const updated = await value<Evidence>("update_issue_evidence", {
        ...edit,
        idempotencyKey: key,
      });
      expect(updated.media).toHaveLength(2);
      expect((await postImage()).id).toBe(rest.id);

      const legacyEdit = { ...edit, version: updated.version };
      const legacy = await value<Evidence>("update_issue_evidence", legacyEdit);
      const legacyKey = "scope:legacy";
      await api.execute(
        "UPDATE uploads SET idempotency_key = $1 WHERE id = $2",
        legacyKey,
        legacy.media.at(-1)!.id,
      );
      const folder = engine === "sqlite" ? "drizzle-sqlite" : "drizzle";
      const name = (await readdir(folder)).find((name) =>
        name.endsWith("_evidence_write_retries"),
      )!;
      const migration = await readFile(join(folder, name, "migration.sql"), "utf8");
      await api.execute(migration.split("--> statement-breakpoint").at(-1)!);
      const replay = await value<Evidence>("update_issue_evidence", {
        ...legacyEdit,
        idempotencyKey: legacyKey,
      });
      expect(replay.version).toBe(legacy.version);
      expect(replay.media.map(({ id }) => id)).toEqual(legacy.media.map(({ id }) => id));
      expect((await postImage()).id).toBe(rest.id);
    });

    test("replays keyed MCP adds and screenshot edits and returns typed refusals", async () => {
      const { identifier: issue, id } = await createIssue("Check keyed evidence tools");
      const { reference } = await stage();
      const create = { uploads: [reference], idempotencyKey: "create:proof" };
      const entry = await add(issue, "Proof", create);
      expect(entry.mediaRevision).toBe(1);
      expect(await add(issue, "Changed title", create)).toEqual(entry);

      const edit = {
        issue,
        evidenceId: entry.id,
        version: entry.version,
        addUploads: [reference],
        idempotencyKey: "edit:screenshot",
      };
      expect(
        await refusal("update_issue_evidence", { ...edit, evidenceId: crypto.randomUUID() }, 404),
      ).toHaveProperty("type", "urn:subspace:problem:evidence-not-found");
      const put = api.store.put;
      let inProgress: unknown;
      const writes = spyOn(api.store, "put").mockImplementationOnce(async (...args) => {
        inProgress = await refusal("update_issue_evidence", edit, 409);
        return put(...args);
      });
      const updated = await value<Evidence>("update_issue_evidence", edit);
      expect(inProgress).toHaveProperty("type", "urn:subspace:problem:upload-in-progress");
      expect(updated.mediaRevision).toBe(2);
      expect(updated.media.at(-1)).toHaveProperty("idempotencyKey", edit.idempotencyKey);
      expect(await value<Evidence>("update_issue_evidence", edit)).toEqual(updated);
      expect(writes).toHaveBeenCalledTimes(1);
      expect((await activity(id)).filter(({ kind }) => kind.startsWith("evidence."))).toHaveLength(
        2,
      );

      await value("remove_issue_evidence", {
        issue,
        evidenceId: entry.id,
        version: updated.version,
      });
      expect(await refusal("update_issue_evidence", edit, 410)).toHaveProperty(
        "type",
        "urn:subspace:problem:evidence-removed",
      );
      expect(
        await refusal("add_issue_evidence", { issue, title: "Proof", ...create }, 410),
      ).toHaveProperty("type", "urn:subspace:problem:evidence-removed");
    });

    test("discards a copied screenshot when another add publishes the same key first", async () => {
      const { identifier: issue, id } = await createIssue("Check concurrent evidence adds");
      const { reference } = await stage();
      const blobs = await api.blobNames();
      const put = api.store.put;
      const idempotencyKey = "create:race";
      let winner: Evidence | undefined;
      spyOn(api.store, "put").mockImplementationOnce(async (...args) => {
        winner = await add(issue, "First to publish", { idempotencyKey });
        return put(...args);
      });

      const replay = await add(issue, "Copy first", { idempotencyKey, uploads: [reference] });
      expect(replay).toEqual(winner!);
      expect((await list(issue)).items).toEqual([winner!]);
      expect(await reservations(id)).toMatchObject([{ evidence_id: null, state: "deleted" }]);
      expect(await api.blobNames()).toEqual(blobs);
    });

    test("consumes the version for a screenshot-only MCP edit and rejects a stale retry", async () => {
      const { identifier: issue, id } = await createIssue("Check screenshot edit versions");
      const entry = await add(issue, "Screenshot revisions");
      const { reference } = await stage();
      const before = await activity(id);
      const target = { issue, evidenceId: entry.id, version: entry.version };
      const edit = { ...target, addUploads: [reference] };
      const updated = await value<Evidence>("update_issue_evidence", edit);
      expect(updated.version).toBe(entry.version + 1);
      expect(updated.media).toHaveLength(1);
      const after = await activity(id);
      expect(after).toHaveLength(before.length + 1);
      expect(after.filter(({ kind }) => kind === "evidence.edited")).toMatchObject([
        { data: { evidenceId: entry.id, addedMediaId: updated.media[0]!.id } },
      ]);
      const saved = await reservations(id);
      expect(saved).toHaveLength(1);

      expect(await refusal("update_issue_evidence", edit, 409)).toMatchObject({
        currentVersion: updated.version,
      });
      const unchanged = await value<Evidence>("update_issue_evidence", {
        ...target,
        version: updated.version,
        title: entry.title,
        addUploads: [],
        removeMediaIds: [],
      });
      expect(unchanged).toEqual(updated);
      expect((await list(issue)).items).toEqual([updated]);
      expect(await reservations(id)).toEqual(saved);
      expect(await activity(id)).toEqual(after);
    });

    test("rejects overlong batches before reading or writing any blob", async () => {
      const { identifier: issue, id } = await createIssue("Bound screenshot requests");
      const entry = await add(issue, "Entry");
      const { reference } = await stage();
      const get = spyOn(api.store, "get");
      const put = spyOn(api.store, "put");
      const refs = Array(issueEvidenceImageMaximum + 1).fill(reference);
      await refusal("add_issue_evidence", { issue, title: "Over limit", uploads: refs }, 400);
      await refusal(
        "update_issue_evidence",
        {
          issue,
          evidenceId: entry.id,
          version: entry.version,
          addUploads: refs,
        },
        400,
      );
      expect(get).not.toHaveBeenCalled();
      expect(put).not.toHaveBeenCalled();
      expect(await reservations(id)).toEqual([]);
    });

    test("validates all source metadata and access before reading any blob", async () => {
      const { identifier: issue, id } = await createIssue("Check screenshot metadata");
      const entry = await add(issue, "Entry");
      const { reference } = await stage();
      const foreign = await stage(outsider);
      const text = await stage(person, "notes.txt", "text/plain", "RXhhbXBsZSBub3Rlcw==");
      const jpeg = Buffer.alloc(maxImageBytes + 1);
      jpeg.set([0xff, 0xd8, 0xff]);
      jpeg.set([0xff, 0xd9], jpeg.length - 2);
      const large = await stage(person, "large.jpg", "image/jpeg", jpeg.toString("base64"));
      const get = spyOn(api.store, "get");
      const put = spyOn(api.store, "put");
      for (const [invalid, status] of [
        [text, 400],
        [large, 400],
        [foreign, 404],
      ] as const) {
        await refusal(
          "add_issue_evidence",
          {
            issue,
            title: "Bad source",
            uploads: [reference, invalid.reference],
          },
          status,
        );
        await refusal(
          "update_issue_evidence",
          {
            issue,
            evidenceId: entry.id,
            version: entry.version,
            addUploads: [reference, invalid.reference],
          },
          status,
        );
      }
      expect(get).not.toHaveBeenCalled();
      expect(put).not.toHaveBeenCalled();
      expect(await reservations(id)).toEqual([]);
    });

    test("replaces screenshots at capacity and keeps text, screenshots and activity on copy failure", async () => {
      const { identifier: issue, id } = await createIssue("Check screenshot updates");
      const { reference } = await stage(captain);
      const entry = await add(
        issue,
        "Full entry",
        {
          uploads: Array(issueEvidenceImageMaximum).fill(reference),
        },
        captain,
      );
      const target = { issue, evidenceId: entry.id, version: entry.version };
      expect(entry.media).toHaveLength(issueEvidenceImageMaximum);
      const get = spyOn(api.store, "get");
      await refusal("update_issue_evidence", { ...target, addUploads: [reference] }, 409, captain);
      expect(get).not.toHaveBeenCalled();
      const removals = entry.media.map(({ id }) => id);
      const replacements = {
        removeMediaIds: removals,
        addUploads: entry.media.map(() => reference),
      };
      const before = await activity(id);
      const blobs = await api.blobNames();
      const put = api.store.put;
      const writes = spyOn(api.store, "put")
        .mockImplementationOnce(put)
        .mockResolvedValueOnce("refused");
      const failed = await tool(
        "update_issue_evidence",
        {
          ...target,
          title: "Failed replacement",
          ...replacements,
        },
        captain,
      );
      expect(failed.isError).toBe(true);
      expect(writes).toHaveBeenCalledTimes(2);
      writes.mockRestore();
      expect((await list(issue, captain)).items).toEqual([entry]);
      expect(await activity(id)).toEqual(before);
      expect(await api.blobNames()).toEqual(blobs);

      await api.trackIssueTouches();
      const relayedCrew = { name: "Example reviewer", model: "Example 1" };
      const updated = await value<Evidence>(
        "update_issue_evidence",
        {
          ...target,
          title: "Replaced screenshots",
          ...replacements,
          relayedCrew,
        },
        captain,
      );
      expect(updated.version).toBe(entry.version + 1);
      expect(updated.media).toHaveLength(issueEvidenceImageMaximum);
      for (const removed of removals) {
        expect(updated.media.map(({ id }) => id)).not.toContain(removed);
        await refusal("view_image", { kind: "evidence", reference: removed }, 404);
      }
      const retained = new Set(entry.media.map(({ id }) => id));
      const added = updated.media.filter(({ id }) => !retained.has(id));
      const events = (await activity(id)).filter(({ kind }) => kind === "evidence.edited");
      expect(events).toHaveLength(2 * issueEvidenceImageMaximum + 1);
      expect(
        await api.rows(
          "SELECT CAST(count(*) AS integer) AS count FROM evidence_test_touches WHERE issue_id = $1",
          id,
        ),
      ).toEqual([{ count: 1 }]);
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ data: { evidenceId: entry.id, relayedCrew } }),
          ...removals.map((removedMediaId) =>
            expect.objectContaining({
              actor: expect.objectContaining({ userId: entry.createdBy.userId }),
              data: { evidenceId: entry.id, relayedCrew, removedMediaId },
            }),
          ),
          ...added.map(({ id: addedMediaId }) =>
            expect.objectContaining({
              actor: expect.objectContaining({ userId: entry.createdBy.userId }),
              data: { evidenceId: entry.id, relayedCrew, addedMediaId },
            }),
          ),
        ]),
      );
    });

    test("returns the REST project evidence JSON with defaults, filters, pagination and access", async () => {
      const first = await createIssue("Calibration example one", completedId);
      const second = await createIssue("Calibration example two", completedId);
      await add(first.identifier, "Calibration", {}, captain);
      await add(second.identifier, "Calibration", {}, captain);
      const rest = "/projects/EVC/evidence";
      const name = "list_project_evidence";
      expect(await value(name, { project: "EVC" }, admin)).toEqual(await request(rest));
      const filters = {
        groupBy: "none",
        state: "completed",
        addedBy: "agents",
        q: "calibration",
        limit: 1,
      };
      const query = new URLSearchParams({ ...filters, limit: "1" });
      const firstPage = await value<typeof ProjectEvidence.Type>(
        name,
        { project: projectId, ...filters },
        admin,
      );
      expect(firstPage).toEqual(await request(`${rest}?${query}`));
      expect(firstPage.nextCursor).toBeString();
      query.set("cursor", firstPage.nextCursor!);
      const next = await value<typeof ProjectEvidence.Type>(
        name,
        {
          project: "EVC",
          ...filters,
          cursor: firstPage.nextCursor,
        },
        admin,
      );
      expect(next).toEqual(await request(`${rest}?${query}`));
      expect(next.items[0]?.id).not.toBe(firstPage.items[0]?.id);
      await refusal(name, { project: "EVC", limit: 201 }, 400);
      await refusal(name, { project: projectId }, 404, outsider);
    });
  });
}
