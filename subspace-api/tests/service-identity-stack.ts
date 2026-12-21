import { expect } from "bun:test";
import { dirname, join } from "node:path";
import { Effect, Exit, Layer, Scope } from "effect";
import { server } from "../src/api";
import { config } from "../src/config";
import { sqliteRuntimeLayer } from "../src/db/sqlite-runtime";
import { bootstrapOwner, deviceChoice } from "../src/pairing-owner";
import { runServiceSwitch } from "../src/service-switch";
import { storage } from "../src/storage";
import { enableServiceIdentities } from "../src/stores/service-switch/policy";
import { agentKey, deviceToken } from "./certificates";
import { isolatedSqliteDatabase } from "./local-sqlite";

const root = join(import.meta.dir, "..");

/**
 * scripts/service-identities.ts with env's database settings, as a deployment runs it: its exit and
 * its JSON line.
 */
export function serviceIdentitiesCommand(
  command: string,
  env: Record<string, string>,
  args: readonly string[] = [],
) {
  const done = Bun.spawnSync(["bun", "scripts/service-identities.ts", command, ...args], {
    cwd: root,
    env: { PATH: process.env.PATH ?? "", ...env },
  });
  const out = done.stdout.toString().trim();
  return {
    exit: done.exitCode,
    output: out ? JSON.parse(out) : null,
    error: done.stderr.toString(),
  };
}

/**
 * Turns the switch on as a deployment with validated proof would: through the store, since the
 * command refuses `enable` in this release.
 */
export const enableServiceIdentitiesForTest = (env: Record<string, string>) =>
  runServiceSwitch(env, (store) => enableServiceIdentities(store, new Date()));

/**
 * An API on a fresh SQLite file, paired to its owner's device, with the fleet "example" and the
 * projects UPD and OTH. The service identity switch is as the migration leaves it: off.
 */
export async function sqliteServiceStack() {
  const fixture = await isolatedSqliteDatabase();
  const scope = await Effect.runPromise(Scope.make());
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const main = probe.port!;
  probe.stop(true);
  const audience = `http://127.0.0.1:${main}`;
  const device = agentKey("p256");
  const key = agentKey();
  const request = (path: string, token?: string, body?: unknown) =>
    fetch(`${audience}/api/v1${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(2000),
    });
  const { invite, owner } = await Effect.runPromise(
    bootstrapOwner({
      externalOrganisation: "sqlite-service-identity",
      displayName: "Example owner",
      email: "owner@example.com",
      lifetime: 3600,
      devices: deviceChoice({}),
      reserved: new Set(),
    }).pipe(Effect.provide(sqliteRuntimeLayer(fixture.path))),
  );
  const settings = config({
    DATABASE_BACKEND: "sqlite",
    SQLITE_DATABASE_PATH: fixture.path,
    PORT: String(main),
    AUTH_PROVIDERS: "pairing",
    AGENT_TOKEN_AUDIENCE: audience,
  });
  await Effect.runPromise(
    Layer.buildWithScope(
      server(settings, null, {
        store: storage({ STORAGE_PATH: join(dirname(fixture.path), "blobs") }),
      }),
      scope,
    ),
  );
  const paired = await request("/pairing/redeem", undefined, {
    invite: invite.token,
    certificate: device.certificate,
  });
  expect(paired.status).toBe(201);
  const asOwner = async (path: string, body?: unknown) =>
    request(path, await deviceToken(device, audience), body);
  expect(
    (
      await asOwner("/fleets", {
        name: "Example Fleet",
        slug: "example",
        ircHost: "irc.example.com",
        ircPort: 6697,
        ircTls: true,
      })
    ).status,
  ).toBe(201);
  const projectIds: string[] = [];
  for (const projectKey of ["UPD", "OTH"]) {
    const project = await asOwner("/projects", { key: projectKey, name: projectKey });
    expect(project.status).toBe(201);
    projectIds.push(((await project.json()) as { id: string }).id);
  }
  const [own, other] = projectIds as [string, string];
  const close = async () => {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await fixture.drop();
  };
  const env = { DATABASE_BACKEND: "sqlite", SQLITE_DATABASE_PATH: fixture.path };
  return { fixture, audience, request, asOwner, owner, own, other, key, env, close };
}
