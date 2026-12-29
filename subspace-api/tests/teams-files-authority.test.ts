import { Database as Sqlite } from "bun:sqlite";
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit, Layer, Scope } from "effect";
import { server } from "../src/api";
import { config } from "../src/config";
import { storage } from "../src/storage";
import { graphMembership } from "../src/teams-files-graph";
import { teamsFilesConfig } from "../src/teams-files-authority";
import { entraTenant, isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

const desktop = "1fec8e78-bce4-4aaf-ab1b-5451cc387264";
const web = "5e3ce6c0-2b1f-4285-8d4b-75ee78787346";
const chatId = "19:files@thread.v2";
const installation = (tenantId: string) => ({
  tenantId,
  chatId,
  audience: randomUUID(),
  clientSecret: randomUUID(),
  organisationId: randomUUID(),
  fleetId: randomUUID(),
  officerId: randomUUID(),
  projectId: randomUUID(),
});

test("Teams files are opt-in and accept one complete server-owned mapping", () => {
  expect(teamsFilesConfig(undefined, "provisioned")).toBeNull();
  const settings = installation(randomUUID());
  for (const invalid of [
    { ...settings, clientSecret: "" },
    { ...settings, chatId: ".." },
    { ...settings, chats: [] },
  ]) {
    expect(() => teamsFilesConfig(JSON.stringify(invalid), "provisioned")).toThrow("TEAMS_FILES");
  }
  expect(JSON.stringify(teamsFilesConfig(JSON.stringify(settings), "provisioned"))).not.toContain(
    settings.clientSecret,
  );
});

test("Graph shares only the application token and recovers from cancellation, failure and expiry", async () => {
  const tenantId = randomUUID(),
    subject = randomUUID();
  const waiting = Promise.withResolvers<void>();
  let time = 0,
    tokens = 0,
    checks = 0,
    expires = 120,
    available = true,
    rejected = false;
  const check = graphMembership(
    installation(tenantId),
    async (url, options) => {
      if (url.endsWith("/token")) {
        tokens++;
        await waiting.promise;
        if (!available) return new Response(null, { status: 503 });
        return Response.json({ access_token: "app-" + tokens, expires_in: expires });
      }
      expect(new Headers(options.headers).get("authorization")).toBe("Bearer app-" + tokens);
      if (rejected) return new Response(null, { status: 401 });
      if (url.endsWith("/members")) {
        checks++;
        return Response.json({
          value: [
            {
              "@odata.type": "#microsoft.graph.aadUserConversationMember",
              userId: subject,
              tenantId,
            },
          ],
        });
      }
      return Response.json({ chatType: "group", id: chatId, tenantId });
    },
    () => time,
  );
  const controller = new AbortController();
  const run = () => check(subject, new AbortController().signal);
  const cancelled = check(subject, controller.signal);
  const other = run();
  controller.abort(new Error("Cancelled"));
  await expect(cancelled).rejects.toThrow("Cancelled");
  waiting.resolve();
  expect(await other).toBe(true);
  time = 59000;
  expect(await run()).toBe(true);
  expect([tokens, checks]).toEqual([1, 2]);
  time = 60000;
  available = false;
  await expect(run()).rejects.toThrow("sign-in unavailable");
  available = true;
  expires = 3600;
  expect(await run()).toBe(true);
  expect(tokens).toBe(3);
  time += 600000;
  expect(await run()).toBe(true);
  expect(tokens).toBe(4);
  rejected = true;
  await expect(run()).rejects.toThrow("membership unavailable");
  rejected = false;
  expect(await run()).toBe(true);
  expect(tokens).toBe(5);
});

for (const engine of ["sqlite", "postgres"]) {
  test.skipIf(engine === "postgres" && !testDatabase)(
    `Teams project files verify SSO, Graph and current assignments on ${engine}`,
    async () => {
      const tenant = await entraTenant();
      const settings = installation(tenant.tenant);
      const { tenantId, organisationId, projectId, fleetId, officerId, audience } = settings;
      const user = randomUUID(),
        subject = randomUUID(),
        initiative = randomUUID(),
        owner = randomUUID(),
        ownerSubject = randomUUID();
      const db =
        engine === "sqlite"
          ? await isolatedSqliteDatabase()
          : await isolatedDatabase("teams_files");
      const sqlite = "path" in db ? new Sqlite(db.path) : null;
      const run = async (statement: string, ...args: string[]) =>
        "client" in db ? db.client.query(statement, args) : sqlite!.query(statement).run(...args);
      const scope = await Effect.runPromise(Scope.make());
      const directory = await mkdtemp(join(tmpdir(), "teams-files-"));
      try {
        await run(
          "insert into organisations(id,provider,external_id,initiative_access_mode) values($1,'entra',$2,'scoped')",
          organisationId,
          tenantId,
        );
        await run(
          "insert into fleets(id,organisation_id,slug,name) values($1,$2,'alpha','Alpha')",
          fleetId,
          organisationId,
        );
        await run(
          "insert into users(id,organisation_id,subject,display_name) values($1,$2,$3,'Sam'),($4,$2,$5,'Alex')",
          user,
          organisationId,
          subject,
          owner,
          ownerSubject,
        );
        await run(
          `insert into users(id,organisation_id,subject,display_name,agent_rank,agent_fleet_id,agent_fleet,agent_model,registered_by_id${sqlite ? ",agent_name_key" : ""}) values($1,$2,$3,'Admiral','rearAdmiral',$4,'alpha','example',$5${sqlite ? ",'admiral'" : ""})`,
          officerId,
          organisationId,
          randomUUID(),
          fleetId,
          owner,
        );
        await run(
          "insert into agent_credentials(organisation_id,user_id,fingerprint,algorithm,certificate,public_key,scopes) values($1,$2,$3,'ES256','example','example',$4)",
          organisationId,
          officerId,
          "a".repeat(64),
          sqlite ? '["api"]' : "{api}",
        );
        await run(
          "insert into initiatives(id,organisation_id,name,owner_id,fleet_id) values($1,$2,'Launch',$3,$4)",
          initiative,
          organisationId,
          owner,
          fleetId,
        );
        await run(
          "insert into projects(id,organisation_id,key,name,lead_id,created_by_user_id,initiative_id,default_state_id) values($1,$2,'FIL','Orbit',$3,$3,$4,$5)",
          projectId,
          organisationId,
          owner,
          initiative,
          randomUUID(),
        );
        await run(
          "insert into project_memberships(organisation_id,project_id,user_id,role) values($1,$2,$3,'contributor')",
          organisationId,
          projectId,
          user,
        );

        let chatType = "group",
          membership = subject,
          memberTenant = tenantId,
          unavailable = false,
          appTokens = 0,
          lookups = 0;
        const authority = `https://login.microsoftonline.com/${tenantId}`;
        const chat = `https://graph.microsoft.com/v1.0/chats/${encodeURIComponent(chatId)}`;
        const graphToken = randomUUID();
        const raw = JSON.stringify(settings);
        const teamsFiles = teamsFilesConfig(raw, "provisioned", async (url, init) => {
          expect(init.redirect).toBe("error");
          if (url === authority + "/discovery/v2.0/keys") {
            return tenant.fetchRemote(authority + "/v2.0/keys", {
              method: "GET",
              headers: new Headers(),
              redirect: "manual",
              signal: AbortSignal.timeout(1000),
            });
          }
          if (url === authority + "/oauth2/v2.0/token") {
            expect(init.method).toBe("POST");
            expect(Object.fromEntries(init.body as URLSearchParams)).toEqual({
              grant_type: "client_credentials",
              client_id: audience,
              client_secret: settings.clientSecret,
              scope: "https://graph.microsoft.com/.default",
            });
            appTokens++;
            return Response.json({ access_token: graphToken, expires_in: 3600 });
          }
          expect(new Headers(init.headers).get("authorization")).toBe("Bearer " + graphToken);
          if (url === chat) {
            lookups++;
            if (unavailable) return new Response(null, { status: 503 });
            return Response.json({ chatType, id: chatId, tenantId });
          }
          const next = chat + "/members?%24skiptoken=two";
          if (url === chat + "/members")
            return Response.json({ value: [], "@odata.nextLink": next });
          if (url === next)
            return Response.json({
              value: [
                {
                  "@odata.type": "#microsoft.graph.aadUserConversationMember",
                  userId: membership,
                  tenantId: memberTenant,
                },
              ],
            });
          throw new Error("Unexpected Graph resource.");
        });
        const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
        const port = probe.port!;
        probe.stop(true);
        const options = config({
          ...tenant.env,
          PORT: String(port),
          TEAMS_FILES: raw,
          ...("url" in db
            ? { DATABASE_URL: db.url }
            : { DATABASE_BACKEND: "sqlite", SQLITE_DATABASE_PATH: db.path }),
        });
        await Effect.runPromise(
          Layer.buildWithScope(
            server({ ...options, teamsFiles }, null, {
              fetchRemote: tenant.fetchRemote,
              store: storage({ STORAGE_PATH: directory }),
            }),
            scope,
          ),
        );
        const claims = { aud: audience, scp: "access_as_user", azp: desktop };
        const token = await tenant.sign(subject, claims);
        const request = async (
          status: number,
          bearer = token,
          upload = false,
          conversation = chatId,
        ) => {
          const body = new FormData();
          body.set("file", new File(["Hello"], "notes.txt", { type: "text/plain" }));
          const response = await fetch(
            `http://127.0.0.1:${port}/api/v1/teams/project-files?chatId=${encodeURIComponent(conversation)}`,
            {
              headers: { authorization: "Bearer " + bearer },
              ...(upload && { method: "POST", body }),
              signal: AbortSignal.timeout(5000),
            },
          );
          const value = await response.json();
          expect(response.status, JSON.stringify(value).slice(0, 200)).toBe(status);
          if (response.ok) expect(response.headers.get("cache-control")).toContain("no-store");
          return value;
        };
        await request(404, token, false, "other");
        for (const field of [
          { aud: tenant.env.ENTRA_AUDIENCE },
          { azp: randomUUID() },
          { tid: randomUUID() },
          { scp: "access_as_user.other" },
          { idtyp: "app" },
          { ver: "1.0" },
          { oid: "Sam" },
        ]) {
          await request(401, await tenant.sign(subject, { ...claims, ...field }));
        }
        await request(401, await tenant.sign(subject, claims, { expires: 1 }));
        await request(401, await (await entraTenant()).sign(subject, claims));
        expect(lookups).toBe(0);
        expect(await request(200)).toEqual({ project: "Orbit", items: [], nextCursor: null });
        const file = await request(201, token, true);
        expect(file).toMatchObject({
          fileName: "notes.txt",
          sizeBytes: 5,
          contentType: "text/plain",
        });
        expect(
          (await request(200, await tenant.sign(subject, { ...claims, azp: web }))).items,
        ).toEqual([file]);
        expect(Object.keys(file).sort()).toEqual([
          "contentType",
          "createdAt",
          "fileName",
          "reference",
          "sizeBytes",
        ]);
        membership = ownerSubject;
        expect((await request(200, await tenant.sign(ownerSubject, claims))).items).toEqual([]);
        membership = randomUUID();
        await request(403, token, true);
        expect(appTokens).toBe(1);
        expect(lookups).toBe(5);
        await request(403, await tenant.sign(membership, claims));
        membership = subject;
        memberTenant = randomUUID();
        await request(403);
        memberTenant = tenantId;
        chatType = "oneOnOne";
        await request(403);
        chatType = "group";
        unavailable = true;
        await request(503);
        unavailable = false;
        await run("update organisations set provider='pairing'");
        await request(403);
        await run(
          "insert into member_identities(organisation_id,user_id,provider,external_organisation,subject) values($1,$2,'entra',$3,$4)",
          organisationId,
          user,
          tenantId,
          subject,
        );
        await request(200);
        await run("update project_memberships set role='viewer'");
        await request(200);
        await request(403, token, true);
        await run("delete from project_memberships");
        await request(403);
        await run(
          "insert into project_memberships(organisation_id,project_id,user_id) values($1,$2,$3)",
          organisationId,
          projectId,
          user,
        );
        await run("update initiatives set fleet_id=null");
        await request(403);
        await run("update initiatives set fleet_id=$1", fleetId);
        await request(200);
        await run("update agent_credentials set revoked_at=" + (sqlite ? "1" : "now()"));
        await request(403);
      } finally {
        await Effect.runPromise(Scope.close(scope, Exit.void));
        sqlite?.close();
        await db.drop();
        await rm(directory, { recursive: true, force: true });
      }
    },
    30000,
  );
}
