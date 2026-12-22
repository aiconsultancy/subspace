import { expect, test } from "bun:test";
import { join } from "node:path";
import { classifyDatabaseClients, rolloutObservation } from "../src/db/rollout-clients";

const revision = "a".repeat(40);
const digest = `sha256:${"b".repeat(64)}`;
const app = `subspace-api/${revision}`;
const role = "example_api";
const pod = "10.42.1.5";
const now = Date.parse("2026-01-01T10:00:00Z");
const observation = {
  context: "example-cluster",
  namespace: "example",
  deployment: "api",
  deploymentUid: "deployment-uid",
  replicaSetUid: "replica-uid",
  revision,
  digest,
  observedAt: new Date(now - 1000).toISOString(),
  pods: [{ address: pod, startedAt: "2026-01-01T09:59:00Z" }],
};
const client = {
  applicationName: app,
  role,
  clientAddress: pod,
  backendStart: "2026-01-01T09:59:30.000000Z",
};

test("the pinned application name, role and verified pod source must all match", () => {
  const { pods } = rolloutObservation(observation, revision, now);
  expect(classifyDatabaseClients([client], revision, role, pods)).toEqual({
    verified: true,
    clients: [
      {
        applicationName: app,
        clientAddress: pod,
        backendStart: client.backendStart,
        expected: true,
        reason: null,
      },
    ],
  });
  for (const [extra, expected] of [
    [{ clientAddress: "127.0.0.1" }, "loopback client"],
    [{ clientAddress: "::1" }, "loopback client"],
    [{ clientAddress: "::ffff:127.0.0.1" }, "loopback client"],
    [
      { clientAddress: null },
      "client address missing or not attributable (including Unix sockets)",
    ],
    [{ clientAddress: "10.42.1.99" }, "client address is not a verified API pod"],
    [
      { applicationName: `subspace-api/${"f".repeat(40)}` },
      "unrecognised application or different revision",
    ],
    [{ applicationName: "unexpected string" }, "unrecognised application or different revision"],
    [{ role: "other_role" }, "unexpected database role"],
    [
      { backendStart: "2026-01-01T09:58:30.000000Z" },
      "database session predates the current API container",
    ],
    [{ backendStart: null }, "backend start not visible"],
  ] as const) {
    const result = classifyDatabaseClients([client, { ...client, ...extra }], revision, role, pods);
    expect(result.verified).toBe(false);
    expect(result.clients[1]).toMatchObject({ expected: false, reason: expected });
  }
  expect(classifyDatabaseClients([], revision, role, pods).verified).toBe(false);
});

test("untrusted application names are not copied to the report", () => {
  const result = classifyDatabaseClients(
    [{ ...client, applicationName: "unrecognised value" }],
    revision,
    role,
    new Map([[pod, now - 60_000]]),
  );
  expect(result.clients[0]?.applicationName).toBeNull();
});

test("rejects expired, wrong-revision and unassignable rollout evidence", () => {
  expect(() => rolloutObservation(observation, "c".repeat(40), now)).toThrow("mismatched");
  expect(() => rolloutObservation(observation, revision, now + 60_000)).toThrow("stale");
  expect(() =>
    rolloutObservation({ ...observation, pods: [{ address: "127.0.0.1" }] }, revision, now),
  ).toThrow("addresses");
  expect(() => rolloutObservation({ ...observation, pods: [] }, revision, now)).toThrow("Missing");
});

test("the command refuses SQLite before looking for evidence or database sessions", () => {
  const done = Bun.spawnSync(["bun", "scripts/database-clients.ts"], {
    cwd: join(import.meta.dir, ".."),
    env: { PATH: process.env.PATH, DATABASE_BACKEND: "sqlite" },
  });
  expect(done.exitCode).toBe(1);
  expect(done.stdout.toString()).toBe("");
  expect(done.stderr.toString()).toContain("SQLite has no server sessions");
});
