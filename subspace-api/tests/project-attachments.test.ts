import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database as Sqlite } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectAttachment } from "../src/media-contract";
import { projectAttachmentId, projectAttachmentReference } from "../src/project-media";
import { maxIssueBytes } from "../src/file-validation";
import { maxMcpUploadRequestBytes } from "../src/mcp-limits";
import { projectAttachmentReferencePrefix } from "../src/short-reference";
import { storage } from "../src/storage";
import { isolatedDatabase, startApi, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

type Attachment = typeof ProjectAttachment.Type;
type Page<T> = { items: T[]; nextCursor: string | null };
type Person = { token: string; userId: string };
type Role =
  | "admin"
  | "contributor"
  | "viewer"
  | "outsider"
  | "foreign"
  | "captain"
  | "otherCaptain";
type ToolResult<T> = {
  isError?: boolean;
  structuredContent: T;
  content: { type: string; mimeType?: string; text?: string; data?: string }[];
};

const organisation = "example-project-files";
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const text = (body: string) => Buffer.from(body);

test("a short reference names one attachment and resolves back to its UUID", () => {
  const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const reference = projectAttachmentReference(id);
  expect(reference).toMatch(/^ATT-[A-Za-z0-9_-]{22}$/u);
  expect(projectAttachmentId(reference)).toBe(id);
  expect(projectAttachmentId(id.toUpperCase())).toBe(id);
  for (const other of [
    `UPL-${reference.slice(4)}`,
    reference.toLowerCase(),
    `${reference}A`,
    reference.slice(0, -1),
    projectAttachmentReferencePrefix,
    "PAF-1",
  ])
    expect(projectAttachmentId(other)).toBeNull();
});

async function openFixture(engine: "sqlite" | "postgres") {
  const database =
    engine === "sqlite"
      ? await isolatedSqliteDatabase()
      : await isolatedDatabase("project_attachments");
  const directory = await mkdtemp(join(tmpdir(), "project-attachments-"));
  const sqlite = "path" in database ? new Sqlite(database.path) : null;
  const drop = async () => {
    sqlite?.close();
    await database.drop();
    await rm(directory, { recursive: true, force: true });
  };
  try {
    const api = await startApi(
      "url" in database ? database.url : undefined,
      {
        AUTH_PROVIDERS: "dev",
        ENABLE_DEV_AUTH: "true",
        ...("path" in database && {
          DATABASE_BACKEND: "sqlite",
          SQLITE_DATABASE_PATH: database.path,
        }),
      },
      undefined,
      storage({ STORAGE_PATH: join(directory, "blobs") }),
      crypto.getRandomValues(new Uint8Array(32)),
    );
    return {
      ...api,
      async scopeOrganisation(userId: string) {
        const sql = `update organisations set initiative_access_mode = 'scoped'
          where id = (select organisation_id from users where id = $1)`;
        if ("client" in database) await database.client.query(sql, [userId]);
        else sqlite!.query(sql).run(userId);
      },
      async uploadAt(id: string, time: Date) {
        if ("client" in database)
          await database.client.query("update uploads set created_at = $1 where id = $2", [
            time,
            id,
          ]);
        else
          sqlite!.query("update uploads set created_at = $1 where id = $2").run(time.getTime(), id);
      },
      async close() {
        await api.close();
        await drop();
      },
    };
  } catch (error) {
    await drop();
    throw error;
  }
}

for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !testDatabase)(
    `project attachments on ${engine}`,
    () => {
      let api: Awaited<ReturnType<typeof openFixture>>;
      const people = new Map<Role, Person>();
      let projectId: string;
      let siblingId: string;
      let issueId: string;
      let issueFileId: string;

      const who = (role: Role) => people.get(role)!;

      async function json<T>(response: Response, status: number): Promise<T> {
        const body = await response.text();
        expect(response.status, body).toBe(status);
        return (body ? JSON.parse(body) : undefined) as T;
      }

      const request = async <T>(
        path: string,
        status = 200,
        method = "GET",
        data?: unknown,
        role: Role = "admin",
      ) => json<T>(await api.call(`/api/v1${path}`, people.get(role)?.token, method, data), status);

      async function signIn(email: string, org = organisation): Promise<Person> {
        const { accessToken: token } = await request<{ accessToken: string }>(
          "/auth/dev/token",
          200,
          "POST",
          { email, organisation: org },
        );
        return {
          ...(await json<Omit<Person, "token">>(await api.call("/api/v1/me", token), 200)),
          token,
        };
      }

      function send(path: string, role: Role, name: string, type: string, bytes: Buffer) {
        const form = new FormData();
        form.append("file", new Blob([new Uint8Array(bytes)], { type }), name);
        return fetch(`${api.origin}/api/v1${path}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${who(role).token}` },
          body: form,
          signal: AbortSignal.timeout(10_000),
        });
      }

      const upload = async (
        role: Role,
        status = 201,
        name = "notes.txt",
        type = "text/plain",
        bytes = text(`Notes from ${role}.\n`),
        project = projectId,
      ) =>
        json<Attachment>(
          await send(`/projects/${project}/attachments`, role, name, type, bytes),
          status,
        );

      const list = (query = "", role: Role = "admin", project = projectId) =>
        request<Page<Attachment>>(
          `/projects/${project}/attachments${query ? `?${query}` : ""}`,
          200,
          "GET",
          undefined,
          role,
        );

      async function tool<T>(role: Role, name: string, args: object) {
        const response = await api.call(
          "/mcp",
          who(role).token,
          "POST",
          { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
          { Accept: "application/json, text/event-stream" },
        );
        return (await json<{ result: ToolResult<T> }>(response, 200)).result;
      }

      beforeAll(async () => {
        api = await openFixture(engine);
        people.set("admin", await signIn("administrator@example.test"));
        for (const role of ["contributor", "viewer", "outsider"] as const)
          people.set(role, await signIn(`${role}@example.test`));
        people.set("foreign", await signIn("administrator@example.test", "outside-files"));
        const initiativeId = (await request<Page<{ id: string }>>("/me/initiatives")).items[0]!.id;
        const fleet = (slug: string) =>
          request<{ id: string }>("/fleets", 201, "POST", {
            name: `Example ${slug}`,
            slug,
            ircHost: "irc.example.com",
            ircPort: 6697,
            ircTls: true,
          });
        const home = await fleet("home-fleet");
        const away = await fleet("away-fleet");
        await request(`/initiatives/${initiativeId}/fleet`, 200, "PUT", { fleetId: home.id });
        for (const [role, fleetId, email] of [
          ["captain", home.id, "captain@example.test"],
          ["otherCaptain", away.id, "other-captain@example.test"],
        ] as const) {
          await request("/agents", 201, "POST", {
            name: `Example-${role}`,
            rank: "captain",
            fleetId,
            ship: "Example ship",
            defaultModel: "example-model",
            serviceTokenClientId: email,
          });
          people.set(role, await signIn(email));
        }
        const project = (key: string) =>
          request<{ id: string }>("/projects", 201, "POST", {
            key,
            name: `Example ${key}`,
            initiativeId,
          });
        projectId = (await project("PAF")).id;
        siblingId = (await project("PAS")).id;
        issueId = (
          await request<{ id: string }>("/issues", 201, "POST", {
            projectId,
            title: "Issue with a file",
            summary: "Example work",
          })
        ).id;
        const issueFile = await json<{ mediaId: string }>(
          await send(
            `/issues/${issueId}/attachments`,
            "admin",
            "issue.txt",
            "text/plain",
            text("Issue file.\n"),
          ),
          201,
        );
        issueFileId = issueFile.mediaId;
        await api.scopeOrganisation(who("admin").userId);
        await request(`/projects/${projectId}/members/${who("contributor").userId}`, 200, "PUT", {
          role: "contributor",
          version: 1,
        });
        await request(`/projects/${projectId}/members/${who("viewer").userId}`, 200, "PUT", {
          role: "viewer",
          version: 2,
        });
      }, 60_000);

      afterAll(async () => api?.close());

      test("writers upload, viewers are refused and others never see the project", async () => {
        for (const role of ["admin", "contributor", "captain"] as const) {
          const file = await upload(role);
          expect(file).toMatchObject({
            projectId,
            fileName: "notes.txt",
            contentType: "text/plain",
            sizeBytes: text(`Notes from ${role}.\n`).length,
            uploadedBy: { userId: who(role).userId },
            removal: "available",
            url: `/api/v1/projects/${projectId}/attachments/${file.id}/content`,
          });
          expect(file.reference).toBe(projectAttachmentReference(file.id));
          expect(file.sha256).toBe(
            new Bun.CryptoHasher("sha256").update(text(`Notes from ${role}.\n`)).digest("hex"),
          );
        }
        expect((await upload("viewer", 403)) as unknown).toMatchObject({
          detail: "Contributing to this project requires Contributor access.",
        });
        for (const role of ["outsider", "foreign", "otherCaptain"] as const)
          expect((await upload(role, 404)) as unknown).toMatchObject({
            detail: "Project not found.",
          });
        const names = (await list()).items.map((item) => item.uploadedBy.userId);
        expect(names).toHaveLength(3);
      });

      test("readers list, get, download and resolve a reference; others get 404", async () => {
        const [file] = (await list("limit=1")).items;
        for (const role of ["admin", "contributor", "viewer", "captain"] as const) {
          expect((await list("", role)).items.length).toBeGreaterThanOrEqual(3);
          for (const name of [file!.id, file!.reference])
            expect(
              await request<Attachment>(
                `/projects/PAF/attachments/${name}`,
                200,
                "GET",
                undefined,
                role,
              ),
            ).toEqual(file!);
          const download = await api.call(
            `/api/v1/projects/${projectId}/attachments/${file!.reference}/content`,
            who(role).token,
          );
          expect(download.status).toBe(200);
          expect(download.headers.get("content-disposition")).toContain("attachment;");
          expect(download.headers.get("x-content-type-options")).toBe("nosniff");
          expect(
            new Bun.CryptoHasher("sha256").update(await download.arrayBuffer()).digest("hex"),
          ).toBe(file!.sha256);
        }
        for (const role of ["outsider", "foreign", "otherCaptain"] as const) {
          await request(`/projects/${projectId}/attachments`, 404, "GET", undefined, role);
          await request(
            `/projects/${projectId}/attachments/${file!.reference}`,
            404,
            "GET",
            undefined,
            role,
          );
          await request(
            `/projects/${projectId}/attachments/${file!.id}/content`,
            404,
            "GET",
            undefined,
            role,
          );
        }
        expect(
          await request<{ detail: string }>(`/projects/${projectId}/attachments/ATT-unknown`, 404),
        ).toMatchObject({ detail: "Project attachment not found." });
      });

      test("lists newest first, filters by uploader and pages with a bound cursor", async () => {
        const first = await upload(
          "contributor",
          201,
          "early.md",
          "text/markdown",
          text("# Early\n"),
        );
        const second = await upload(
          "contributor",
          201,
          "late.md",
          "text/markdown",
          text("# Late\n"),
        );
        await api.uploadAt(first.id, new Date(Date.UTC(2026, 0, 1)));
        await api.uploadAt(second.id, new Date(Date.UTC(2026, 0, 2)));
        const mine = await list("uploadedBy=me&limit=1", "contributor");
        expect(mine.items.map((item) => item.fileName)).toEqual(["notes.txt"]);
        const next = await list(`uploadedBy=me&limit=1&cursor=${mine.nextCursor}`, "contributor");
        expect(next.items.map((item) => item.id)).toEqual([second.id]);
        const byId = await list(`uploadedBy=${who("contributor").userId}&order=oldest`, "viewer");
        expect(byId.items.map((item) => item.id).slice(0, 2)).toEqual([first.id, second.id]);
        expect(
          byId.items.every((item) => item.uploadedBy.userId === who("contributor").userId),
        ).toBe(true);
        await request(`/projects/${projectId}/attachments?cursor=${mine.nextCursor}`, 400);
      });

      test("issue and project routes never reach each other's files", async () => {
        const file = await upload(
          "admin",
          201,
          "project.txt",
          "text/plain",
          text("Project only.\n"),
        );
        await request(`/issues/attachments/${file.id}`, 404);
        await request(`/issues/media/${file.id}`, 404);
        await request(`/issues/attachments/${file.id}/remove`, 404, "POST");
        await request(`/issues/attachments/${file.id}`, 404, "DELETE");
        await request(`/issues/${issueId}/attachments/${file.id}/restore`, 404, "POST");
        const issueFiles = await request<Page<{ mediaId: string }>>(
          `/issues/${issueId}/attachments`,
        );
        expect(issueFiles.items.map((item) => item.mediaId)).toEqual([issueFileId]);
        for (const kind of ["attachment"] as const) {
          const page = await tool("admin", "subspace_read_text_page", { kind, reference: file.id });
          expect(page).toMatchObject({ isError: true, structuredContent: { status: 404 } });
          const image = await tool("admin", "subspace_view_image", { kind, reference: file.id });
          expect(image).toMatchObject({ isError: true, structuredContent: { status: 404 } });
        }
        await request(`/projects/${projectId}/attachments/${issueFileId}`, 404);
        await request(`/projects/${projectId}/attachments/${issueFileId}`, 404, "DELETE");
        await request(`/projects/${siblingId}/attachments/${file.reference}`, 404);
        await request(`/projects/${siblingId}/attachments/${file.id}/content`, 404);
        await request(`/projects/${siblingId}/attachments/${file.id}`, 404, "DELETE");
        expect((await list("", "admin", siblingId)).items).toEqual([]);
        expect(await request(`/projects/${projectId}/attachments/${file.id}`)).toMatchObject({
          id: file.id,
        });
      });

      test("refuses files whose type, size or bytes are not allowed", async () => {
        await upload("admin", 400, "page.html", "text/html", text("<p>Example</p>"));
        await upload("admin", 400, "image.png", "image/png", text("not an image"));
        // The multipart limit refuses an oversized body before it is read, as on issue files.
        await upload("admin", 413, "notes.txt", "text/plain", Buffer.alloc(10_000_001, 65));
      });

      test("writers delete; the file is gone and the deletion is audited", async () => {
        const file = await upload(
          "contributor",
          201,
          "remove.txt",
          "text/plain",
          text("Remove me.\n"),
        );
        const path = `/projects/${projectId}/attachments/${file.reference}`;
        await request(path, 403, "DELETE", undefined, "viewer");
        for (const role of ["outsider", "foreign", "otherCaptain"] as const)
          await request(path, 404, "DELETE", undefined, role);
        await request(path, 403, "DELETE", undefined, "captain");
        expect(await request<boolean>(path, 200, "DELETE", undefined, "contributor")).toBe(true);
        expect(await request<boolean>(path, 200, "DELETE", undefined, "admin")).toBe(false);
        await request(path, 404);
        await request(`${path}/content`, 404);
        expect((await list()).items.map((item) => item.id)).not.toContain(file.id);
        const audit = await request<Page<{ action: string; entityId: string; projectId: string }>>(
          `/audit?entityType=ProjectAttachment&entityId=${file.id}`,
        );
        expect(audit.items.map((item) => item.action).toSorted()).toEqual([
          "project.attachmentAdded",
          "project.attachmentDeleted",
        ]);
        expect(audit.items.every((item) => item.projectId === projectId)).toBe(true);
      });

      test("an agent can delete their own upload through either route", async () => {
        const one = await upload("captain", 201, "agent-one.txt", "text/plain", text("First.\n"));
        expect(
          await request<boolean>(
            `/projects/${projectId}/attachments/${one.reference}`,
            200,
            "DELETE",
            undefined,
            "captain",
          ),
        ).toBe(true);
        const two = await upload("captain", 201, "agent-two.txt", "text/plain", text("Second.\n"));
        const result = await tool("captain", "subspace_delete_project_attachment", {
          attachment: two.reference,
        });
        expect(result).toMatchObject({ isError: false, content: [{ text: "true" }] });
      });

      test("the project file tool allows large uploads with bounded metadata and chat keeps its limit", async () => {
        const base64 = Buffer.alloc(512_000, 65).toString("base64");
        const response = await api.call("/mcp", who("admin").token, "POST", {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "subspace_create_chat_upload", arguments: { base64 } },
        });
        expect(response.status).toBe(413);
        const oversizedEnvelope = await api.call("/mcp", who("admin").token, "POST", {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "subspace_create_project_attachment",
            arguments: { project: "PAF", fileName: "too-much-metadata.md", base64 },
            metadata: Array.from({ length: 10_000 }, () => "sample metadata for the request"),
          },
        });
        expect(oversizedEnvelope.status).toBe(413);
        const upload = await tool<Attachment>("admin", "subspace_create_project_attachment", {
          project: "PAF",
          fileName: "large.md",
          contentType: "text/markdown",
          base64,
        });
        expect(upload).toMatchObject({ isError: false, structuredContent: { sizeBytes: 512_000 } });
      });

      test("an archived project keeps its files readable and refuses changes", async () => {
        const archived = (
          await request<{ id: string }>("/projects", 201, "POST", { key: "PAZ", name: "Archived" })
        ).id;
        const file = await upload(
          "admin",
          201,
          "kept.txt",
          "text/plain",
          text("Kept.\n"),
          archived,
        );
        await request(`/projects/${archived}/archive`, 200, "POST", {});
        expect((await list("", "admin", archived)).items[0]).toMatchObject({
          id: file.id,
          removal: "archived",
        });
        await upload("admin", 409, "late.txt", "text/plain", text("Too late.\n"), archived);
        await request(`/projects/${archived}/attachments/${file.id}`, 409, "DELETE");
        const download = await api.call(
          `/api/v1/projects/${archived}/attachments/${file.id}/content`,
          who("admin").token,
        );
        expect(await download.text()).toBe("Kept.\n");
      });

      test("MCP imports an independent file only into a writable issue in its own project", async () => {
        const original = text("Project brief.\n");
        const source = await upload("admin", 201, "plan.txt", "text/plain", original);
        const sibling = await upload("admin", 201, "plan.txt", "text/plain", original, siblingId);
        const copy = (
          role: Role,
          attachment: string,
          relayedCrew?: { name: string; model: string },
        ) =>
          tool<{ mediaId: string; url: string }>(role, "subspace_import_project_attachment", {
            issue: issueId,
            attachment,
            relayedCrew,
          });
        for (const [role, attachment, status] of [
          ["viewer", source.reference, 403],
          ["outsider", source.reference, 404],
          ["foreign", source.reference, 404],
          ["otherCaptain", source.reference, 404],
          ["admin", sibling.reference, 404],
          ["admin", issueFileId, 404],
        ] as const) {
          expect(await copy(role, attachment)).toMatchObject({
            isError: true,
            structuredContent: { status },
          });
        }
        const imported = await copy("contributor", source.reference);
        expect(imported.isError).toBeFalsy();
        const { mediaId, url } = imported.structuredContent;
        expect(mediaId).not.toBe(source.id);
        expect(imported.structuredContent).toMatchObject({
          fileName: source.fileName,
          contentType: source.contentType,
          sha256: source.sha256,
          sizeBytes: original.length,
          kind: "file",
          markdownReference: `subspace-media:${mediaId}`,
        });
        expect((await copy("contributor", source.id)).structuredContent).toEqual(
          imported.structuredContent,
        );
        const audit = await request<Page<unknown>>(
          `/audit?entityType=IssueAttachment&entityId=${mediaId}`,
        );
        expect(audit.items).toMatchObject([
          {
            actorId: who("contributor").userId,
            action: "issue.attachmentAdded",
            changes: { projectAttachmentId: source.id, issueId },
          },
        ]);
        const relayedCrew = { name: "Pilot", model: "example-model" };
        const crewCopy = await copy("captain", source.reference, relayedCrew);
        expect(crewCopy.structuredContent).toMatchObject({ relayedCrew });
        expect(crewCopy.structuredContent.mediaId).not.toBe(mediaId);
        expect((await copy("captain", source.reference, relayedCrew)).structuredContent).toEqual(
          crewCopy.structuredContent,
        );
        await request(`/projects/${projectId}/attachments/${source.reference}`, 200, "DELETE");
        expect(await copy("contributor", source.reference)).toMatchObject({
          isError: true,
          structuredContent: { status: 404 },
        });
        const download = await api.call(url, who("viewer").token);
        expect(download.status).toBe(200);
        expect(Buffer.from(await download.arrayBuffer())).toEqual(original);
      });

      test("MCP tools upload, find, read and delete through project access", async () => {
        const created = await tool<Attachment>("captain", "subspace_create_project_attachment", {
          project: "PAF",
          fileName: "brief.md",
          contentType: "text/markdown",
          base64: text("# Brief\n\nAgent upload.\n").toString("base64"),
        });
        expect(created.isError).toBeFalsy();
        const { reference, id } = created.structuredContent;
        // A retry of the same file returns the one already added rather than a copy.
        const retried = await tool<Attachment>("captain", "subspace_create_project_attachment", {
          project: "PAF",
          fileName: "brief.md",
          contentType: "text/markdown",
          base64: text("# Brief\n\nAgent upload.\n").toString("base64"),
        });
        expect(retried.structuredContent).toEqual(created.structuredContent);
        // The largest file the tool takes fits in one MCP request.
        const largest = await tool<Attachment>("captain", "subspace_create_project_attachment", {
          project: "PAF",
          fileName: "largest.txt",
          contentType: "text/plain",
          base64: Buffer.alloc(maxIssueBytes, 97).toString("base64"),
        });
        expect(largest.isError).toBeFalsy();
        expect(largest.structuredContent.sizeBytes).toBe(maxIssueBytes);
        expect(
          (
            await tool<boolean>("captain", "subspace_delete_project_attachment", {
              attachment: largest.structuredContent.reference,
            })
          ).isError,
        ).toBeFalsy();
        // A file too large for one MCP request is refused by /mcp itself.
        const oversized = await api.call(
          "/mcp",
          who("captain").token,
          "POST",
          {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
              name: "subspace_create_project_attachment",
              arguments: {
                project: "PAF",
                fileName: "large.txt",
                contentType: "text/plain",
                base64: Buffer.alloc(maxMcpUploadRequestBytes, 97).toString("base64"),
              },
            },
          },
          { Accept: "application/json, text/event-stream" },
        );
        expect(oversized.status).toBe(413);
        const latest = await tool<Page<Attachment>>(
          "captain",
          "subspace_list_project_attachments",
          {
            project: "PAF",
            uploadedBy: "me",
            limit: 1,
          },
        );
        expect(latest.structuredContent.items.map((item) => item.reference)).toEqual([reference]);
        const got = await tool<Attachment>("viewer", "subspace_get_project_attachment", {
          project: projectId,
          attachment: reference,
        });
        expect(got.structuredContent).toMatchObject({ id, fileName: "brief.md" });
        // A pasted reference alone resolves; the file's own project still decides access.
        const pasted = await tool<Attachment>("viewer", "subspace_get_project_attachment", {
          attachment: reference,
        });
        expect(pasted.structuredContent).toEqual(got.structuredContent);
        const read = await tool<{ text: string; nextOffset: number | null }>(
          "viewer",
          "subspace_read_project_attachment",
          { attachment: id },
        );
        expect(read.structuredContent).toMatchObject({
          text: "# Brief\n\nAgent upload.\n",
          nextOffset: null,
          attachment: { reference, fileName: "brief.md" },
        });
        const image = await upload("admin", 201, "pixel.png", "image/png", png);
        const view = await tool("captain", "subspace_read_project_attachment", {
          project: "PAF",
          attachment: image.reference,
        });
        expect(view.content).toEqual([
          { type: "image", mimeType: "image/png", data: png.toString("base64") },
        ]);
        expect(
          await tool("viewer", "subspace_create_project_attachment", {
            project: "PAF",
            fileName: "brief.md",
            contentType: "text/markdown",
            base64: text("# Viewer\n").toString("base64"),
          }),
        ).toMatchObject({ isError: true, structuredContent: { status: 403 } });
        for (const role of ["otherCaptain", "outsider"] as const)
          for (const name of [
            "subspace_get_project_attachment",
            "subspace_read_project_attachment",
          ])
            for (const scope of [{ project: "PAF" }, {}])
              expect(await tool(role, name, { ...scope, attachment: reference })).toMatchObject({
                isError: true,
                structuredContent: { status: 404 },
              });
        expect(
          await tool("admin", "subspace_get_project_attachment", {
            project: siblingId,
            attachment: reference,
          }),
        ).toMatchObject({ isError: true, structuredContent: { status: 404 } });
        expect(
          await tool("otherCaptain", "subspace_delete_project_attachment", {
            attachment: reference,
          }),
        ).toMatchObject({ isError: true, structuredContent: { status: 404 } });
        expect(
          await tool("viewer", "subspace_delete_project_attachment", {
            project: "PAF",
            attachment: reference,
          }),
        ).toMatchObject({ isError: true, structuredContent: { status: 403 } });
        const deleted = await tool<boolean>("captain", "subspace_delete_project_attachment", {
          attachment: reference,
        });
        expect(deleted.isError).toBeFalsy();
        expect(
          await tool("captain", "subspace_get_project_attachment", {
            project: "PAF",
            attachment: reference,
          }),
        ).toMatchObject({ isError: true, structuredContent: { status: 404 } });
      });
    },
  );
}
