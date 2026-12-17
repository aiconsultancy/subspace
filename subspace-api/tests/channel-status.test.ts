import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { channelStatus, channelStatuses, reconcileChannelStatus } from "../src/channel-status";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import { agentNameValues } from "../src/db/sqlite-agent-name";
import { decisionTextValues } from "../src/db/sqlite-decision-text";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import { shipNameValues } from "../src/db/sqlite-ship-name";
import type { Member } from "../src/identity";
import * as postgres from "../src/schema";
import { deadline, fitBriefing, freshness } from "../src/stores/channel-status";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

const minute = 60_000;
test("schedule preserves the anchor and skips missed intervals in one check", () => {
  const due = deadline(0, null, 240);
  expect(due).toBe(240 * minute);
  expect(deadline(210 * minute, due, 30)).toBe(due);
  expect(deadline(due, due, 30)).toBe(270 * minute);
  expect(deadline(725 * minute, due, 240)).toBe(960 * minute);
});

test("only the lease, changed sources and a missed deadline affect freshness", () => {
  const stored = { fingerprint: "a", checkedAt: 0, nextDueAt: -4 * minute };
  expect(freshness(stored, "a", 179999)).toBe("current");
  expect(freshness(stored, "a", 180000)).toBe("unverified");
  expect(freshness(stored, "b", 0)).toBe("pending");
  expect(freshness(stored, "b", minute)).toBe("stale");
});

test("rendered text is bounded by both words and code points", () => {
  const exact = { headline: "🛰".repeat(480), body: "", nextStep: "" };
  expect(fitBriefing(exact)).toEqual(exact);
  expect(fitBriefing({ ...exact, headline: exact.headline + "a" }).headline).toBe("Work updated.");
  expect(fitBriefing({ ...exact, headline: "word ".repeat(61) }).headline).toBe("Work updated.");
});

function fixture() {
  const organisationId = crypto.randomUUID();
  const owner = {
    id: crypto.randomUUID(),
    organisationId,
    subject: "owner",
    displayName: "Reader",
    role: "admin" as const,
  };
  const fleet = { id: crypto.randomUUID(), organisationId, name: "Example", slug: "example" };
  const ship = { id: crypto.randomUUID(), organisationId, fleetId: fleet.id, name: "Bridge" };
  const agent = (rank: "rearAdmiral" | "captain", name: string) => ({
    id: crypto.randomUUID(),
    organisationId,
    subject: name,
    ...agentNameValues({ name }),
    agentRank: rank,
    agentFleet: fleet.slug,
    agentFleetId: fleet.id,
    agentModel: "example-model",
    agentShip: rank === "captain" ? ship.name : null,
    agentShipId: rank === "captain" ? ship.id : null,
    agentIrcNick: name,
    username: name,
    registeredById: owner.id,
  });
  const captain = agent("captain", "raven");
  const initiativeId = crypto.randomUUID();
  const projectId = crypto.randomUUID();
  const started = crypto.randomUUID();
  const completed = crypto.randomUUID();
  const issueId = crypto.randomUUID();
  return {
    project: {
      id: projectId,
      organisationId,
      initiativeId,
      key: "WEB",
      name: "Web",
      leadId: owner.id,
      createdByUserId: owner.id,
      defaultStateId: started,
    },
    states: [
      {
        id: started,
        organisationId,
        projectId,
        name: "Started",
        type: "started" as const,
        position: 0,
      },
      {
        id: completed,
        organisationId,
        projectId,
        name: "Done",
        type: "completed" as const,
        position: 1,
      },
    ],
    completed,
    issue: {
      id: issueId,
      organisationId,
      projectId,
      identifier: "WEB-1",
      number: 1,
      title: "Ship task",
      summary: "Example",
      createdById: owner.id,
      assigneeId: captain.id,
      stateId: started,
      priority: 1,
    },
    decision: {
      id: crypto.randomUUID(),
      organisationId,
      projectId,
      identifier: "D-00001-WEB",
      title: "Approve change?",
      decision: "Choose",
      context: "",
      why: "",
      alternatives: "",
      implications: "",
      recordedById: owner.id,
      assigneeId: owner.id,
      primaryIssueId: issueId,
      madeByType: "human" as const,
      madeByUserId: owner.id,
      decidedOn: "2026-01-02",
    },
    organisation: {
      id: organisationId,
      provider: "dev" as const,
      externalId: organisationId,
      initiativeAccessMode: "scoped" as const,
    },
    owner,
    fleet,
    ship,
    agents: [agent("rearAdmiral", "osprey"), captain],
    initiative: {
      id: initiativeId,
      organisationId,
      name: "Example",
      ownerId: owner.id,
      fleetId: fleet.id,
    },
  };
}

const signed = (officer: Member): Member => ({
  ...officer,
  keyCredential: { id: crypto.randomUUID(), scopes: ["api"] },
});
function verify(
  owner: Member,
  admiral: Member,
  captain: Member,
  complete: Effect.Effect<unknown, unknown>,
  resolve: Effect.Effect<unknown, unknown>,
  revoke: Effect.Effect<unknown, unknown>,
) {
  return Effect.gen(function* () {
    const fleet = admiral.agentFleetId!;
    const shipId = captain.agentShipId!;
    const options = { intervalMinutes: 240 };
    const publish = () => reconcileChannelStatus(signed(admiral), fleet, options);
    const refresh = () =>
      reconcileChannelStatus(signed(admiral), fleet, { ...options, refresh: true });
    const read = () => channelStatus(owner, fleet, {});
    expect((yield* read()).enabled).toBe(false);
    expect(yield* Effect.flip(reconcileChannelStatus(admiral, fleet, options))).toMatchObject({
      status: 403,
    });
    expect(
      yield* Effect.flip(reconcileChannelStatus(signed(captain), fleet, options)),
    ).toMatchObject({ status: 403 });
    expect(
      yield* Effect.flip(reconcileChannelStatus(signed(captain), crypto.randomUUID(), {})),
    ).toMatchObject({ status: 403 });
    expect(
      yield* Effect.flip(channelStatus(owner, fleet, { shipId: crypto.randomUUID() })),
    ).toMatchObject({ status: 404 });
    const checks = yield* Effect.all([publish(), publish()], { concurrency: 2 });
    expect(checks.filter((c) => c.changed)).toHaveLength(1);
    const initial = checks.find((c) => c.changed)!;
    expect(initial).toMatchObject({ changed: true, revision: 1 });
    expect(yield* publish()).toEqual({ ...initial, changed: false });
    expect(yield* reconcileChannelStatus(signed(captain), fleet, {})).toEqual({
      changed: true,
      revision: 1,
      nextDueAt: null,
    });
    const channels = (yield* channelStatuses(owner, fleet)).items;
    expect(channels.filter((i) => i.freshness === "current").map((i) => i.shipId)).toEqual([
      null,
      shipId,
    ]);
    const active = yield* read();
    expect(active.current?.phase).toBe("started");
    expect(active.actions).toMatchObject([{ reference: "D-00001-WEB", urgent: true }]);
    expect((yield* channelStatus(owner, fleet, { shipId })).actions).toEqual(active.actions);
    yield* resolve;
    expect((yield* channelStatuses(owner, fleet)).items.flatMap((row) => row.actions)).toEqual([]);
    expect(yield* refresh()).toEqual({ ...initial, changed: false });
    yield* complete;
    expect((yield* read()).freshness).toBe("pending");
    expect(yield* publish()).toEqual({ ...initial, changed: false });
    expect(yield* refresh()).toEqual({ ...initial, revision: 2 });
    expect(yield* refresh()).toEqual({ ...initial, revision: 2, changed: false });
    const current = yield* read();
    expect(current.current?.phase).toBe("completed");
    expect(current.current).toMatchObject({ revision: 2, author: "osprey", generated: true });
    expect(current.history.map((row) => row.revision)).toEqual([1]);
    expect((yield* channelStatus(owner, fleet, { before: 1 })).history).toHaveLength(0);
    yield* revoke;
    expect(yield* Effect.flip(reconcileChannelStatus(signed(captain), fleet, {}))).toMatchObject({
      status: 403,
    });
    expect(yield* channelStatus(owner, fleet, { shipId })).toMatchObject({
      enabled: false,
      current: null,
      history: [],
      freshness: "unverified",
    });
  });
}

test("SQLite scopes officers and reconciles each channel independently", () =>
  withSqlite((db) =>
    Effect.gen(function* () {
      const f = fixture();
      yield* db.insert(sqlite.organisations).values(f.organisation);
      const [owner] = yield* db.insert(sqlite.users).values(f.owner).returning();
      yield* db.insert(sqlite.fleets).values(f.fleet);
      yield* db
        .insert(sqlite.fleetAccess)
        .values({ fleetId: f.fleet.id, allMembersObserver: true });
      yield* db.insert(sqlite.ships).values({ ...f.ship, ...shipNameValues(f.ship) });
      const [ra, captain] = yield* db.insert(sqlite.users).values(f.agents).returning();
      yield* db.insert(sqlite.initiatives).values(f.initiative);
      yield* db.insert(sqlite.initiativeMemberships).values(
        f.agents.map((a) => ({
          organisationId: f.owner.organisationId,
          initiativeId: f.initiative.id,
          userId: a.id,
          role: "contributor" as const,
        })),
      );
      yield* db.insert(sqlite.projects).values(f.project);
      yield* db
        .insert(sqlite.states)
        .values(f.states.map((s) => ({ ...s, ...workflowStateNameValues(s) })));
      yield* db.insert(sqlite.issues).values({ ...f.issue, ...issueTextValues(f.issue) });
      yield* db
        .insert(sqlite.decisions)
        .values({ ...f.decision, ...decisionTextValues(f.decision) });
      yield* verify(
        owner!,
        ra!,
        captain!,
        db
          .update(sqlite.issues)
          .set({ stateId: f.completed })
          .where(eq(sqlite.issues.id, f.issue.id)),
        db
          .update(sqlite.decisions)
          .set({ status: "accepted" })
          .where(eq(sqlite.decisions.id, f.decision.id)),
        db.update(sqlite.users).set({ active: false }).where(eq(sqlite.users.id, captain!.id)),
      ).pipe(
        Effect.provideService(SelectedDatabase, {
          backend: "sqlite",
          ...sqliteIssueActivity(db, () => Effect.void),
        }),
      );
      const selected = SelectedDatabase.of({
        backend: "sqlite",
        ...sqliteIssueActivity(db, () => Effect.void),
      });
      const [reader] = yield* db
        .insert(sqlite.users)
        .values({
          organisationId: f.owner.organisationId,
          subject: "reader",
          displayName: "Viewer",
        })
        .returning();
      const read = () =>
        channelStatus(reader!, f.fleet.id, {}).pipe(
          Effect.provideService(SelectedDatabase, selected),
        );
      expect(yield* Effect.flip(read())).toMatchObject({ status: 404 });
      yield* db.insert(sqlite.initiativeMemberships).values({
        organisationId: f.owner.organisationId,
        initiativeId: f.initiative.id,
        userId: reader!.id,
        role: "viewer",
      });
      expect(yield* read()).toMatchObject({ current: { revision: 2 }, history: [{ revision: 1 }] });
      yield* reconcileChannelStatus(signed(ra!), f.fleet.id, { intervalMinutes: 240 }).pipe(
        Effect.provideService(SelectedDatabase, selected),
      );
      expect((yield* read()).current?.author).toBe("osprey");
      yield* db.update(sqlite.fleetAccess).set({ allMembersObserver: false });
      expect(yield* Effect.flip(read())).toMatchObject({ status: 404 });
      expect(
        yield* Effect.flip(
          channelStatuses(owner!, f.fleet.id).pipe(
            Effect.provideService(SelectedDatabase, selected),
          ),
        ),
      ).toMatchObject({ status: 404 });
      const observer = (userId: string) =>
        db.insert(sqlite.fleetAccessGrants).values({
          organisationId: f.organisation.id,
          fleetId: f.fleet.id,
          userId,
          role: "observer",
        });
      yield* observer(reader!.id);
      expect((yield* read()).history).toHaveLength(1);
      yield* db.delete(sqlite.fleetAccessGrants);
      expect(yield* Effect.flip(read())).toMatchObject({ status: 404 });
      yield* db.update(sqlite.fleetAccess).set({ allMembersObserver: true });
      yield* db
        .update(sqlite.channelStatuses)
        .set({ checkedAt: Date.now() - 3 * minute })
        .where(eq(sqlite.channelStatuses.channelKey, "starbase"));
      expect(yield* read()).toMatchObject({ enabled: true, freshness: "unverified" });
      yield* db
        .update(sqlite.channelStatuses)
        .set({ checkedAt: Date.now() - 10 * minute })
        .where(eq(sqlite.channelStatuses.channelKey, "starbase"));
      expect(yield* read()).toMatchObject({ enabled: false, freshness: "unverified" });
      yield* db
        .delete(sqlite.initiativeMemberships)
        .where(eq(sqlite.initiativeMemberships.userId, reader!.id));
      expect(yield* Effect.flip(read())).toMatchObject({ status: 404 });
      const other = {
        ...f.project,
        id: crypto.randomUUID(),
        name: "Other",
        key: "APP",
        defaultStateId: crypto.randomUUID(),
      };
      yield* db.insert(sqlite.projects).values(other);
      yield* db.insert(sqlite.projectMemberships).values({
        organisationId: f.organisation.id,
        projectId: other.id,
        userId: reader!.id,
        role: "viewer",
      });
      const refresh = () =>
        reconcileChannelStatus(signed(ra!), f.fleet.id, { intervalMinutes: 240 }).pipe(
          Effect.provideService(SelectedDatabase, selected),
        );
      yield* refresh();
      expect((yield* read()).current?.phase).toBe("idle");
      // The project-only reader must stop narrowing the briefing as soon as
      // fleet access is removed, even though the project grant is unchanged.
      const ownerView = () =>
        channelStatus(owner!, f.fleet.id, {}).pipe(
          Effect.provideService(SelectedDatabase, selected),
        );
      yield* observer(owner!.id);
      yield* db.update(sqlite.fleetAccess).set({ allMembersObserver: false });
      expect(yield* Effect.flip(read())).toMatchObject({ status: 404 });
      expect((yield* ownerView()).current).toBeNull();
      yield* refresh();
      expect((yield* ownerView()).current?.phase).toBe("completed");
      yield* observer(reader!.id);
      yield* refresh();
      expect((yield* ownerView()).current?.phase).toBe("idle");
      yield* db.update(sqlite.users).set({ active: false }).where(eq(sqlite.users.id, reader!.id));
      expect((yield* refresh()).changed).toBe(true);
      const full = yield* ownerView();
      expect(full.current?.phase).toBe("completed");
      yield* db
        .update(sqlite.users)
        .set({ agentShipId: null })
        .where(eq(sqlite.users.id, captain!.id));
      yield* db.delete(sqlite.ships).where(eq(sqlite.ships.id, f.ship.id));
      const remaining = yield* db.select().from(sqlite.channelStatuses);
      expect(remaining.map((r) => r.channelKey)).toEqual(Array(6).fill("starbase"));

      // Keep just the latest audience and follow an exclusive cursor across the page boundary.
      const latest = remaining.find((row) => row.revision === full.current?.revision)!;
      yield* db
        .update(sqlite.channelStatuses)
        .set({ publishedAt: Date.now() - 31 * 24 * 60 * minute });
      yield* db.insert(sqlite.channelStatuses).values(
        Array.from({ length: 22 }, (_, index) => ({
          ...latest,
          revision: latest.revision + index + 1,
        })),
      );
      const page = (before?: number) =>
        channelStatus(owner!, f.fleet.id, { before }).pipe(
          Effect.provideService(SelectedDatabase, selected),
        );
      const first = yield* page();
      expect(first.history).toHaveLength(20);
      expect(first.nextBefore).toBe(latest.revision + 2);
      const last = yield* page(first.nextBefore!);
      expect(last.history.map((entry) => entry.revision)).toEqual([latest.revision + 1]);
      expect(last.nextBefore).toBeNull();
      expect((yield* refresh()).changed).toBe(false);
      expect(yield* db.select().from(sqlite.channelStatuses)).toHaveLength(22);
      // A move writes an alias even when the reader cannot see the destination.
      yield* db.insert(sqlite.issueAliases).values({
        organisationId: f.organisation.id,
        issueId: f.issue.id,
        identifier: f.issue.identifier,
      });
      expect(yield* page()).toMatchObject({ enabled: false, current: null, history: [] });
      expect((yield* refresh()).changed).toBe(true);
      expect((yield* page()).history).toEqual([]);
    }),
  ));

describe.skipIf(!testDatabase)("PostgreSQL channel statuses", () => {
  test("scopes officers and reconciles each channel independently", async () => {
    const database = await isolatedDatabase("channel_status");
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* Database;
          const f = fixture();
          yield* db.insert(postgres.organisations).values(f.organisation);
          const [owner] = yield* db.insert(postgres.users).values(f.owner).returning();
          yield* db.insert(postgres.fleets).values(f.fleet);
          yield* db
            .insert(postgres.fleetAccess)
            .values({ fleetId: f.fleet.id, allMembersObserver: true });
          yield* db.insert(postgres.ships).values(f.ship);
          const [ra, captain] = yield* db.insert(postgres.users).values(f.agents).returning();
          yield* db.insert(postgres.initiatives).values(f.initiative);
          yield* db.insert(postgres.initiativeMemberships).values(
            f.agents.map((a) => ({
              organisationId: f.owner.organisationId,
              initiativeId: f.initiative.id,
              userId: a.id,
              role: "contributor" as const,
            })),
          );
          yield* db.insert(postgres.projects).values(f.project);
          yield* db.insert(postgres.states).values(f.states);
          yield* db.insert(postgres.issues).values(f.issue);
          yield* db.insert(postgres.decisions).values(f.decision);
          yield* verify(
            owner!,
            ra!,
            captain!,
            db
              .update(postgres.issues)
              .set({ stateId: f.completed })
              .where(eq(postgres.issues.id, f.issue.id)),
            db
              .update(postgres.decisions)
              .set({ status: "accepted" })
              .where(eq(postgres.decisions.id, f.decision.id)),
            db
              .update(postgres.users)
              .set({ active: false })
              .where(eq(postgres.users.id, captain!.id)),
          );
        }).pipe(Effect.provide(databaseLayer(database.url))),
      );
    } finally {
      await database.drop();
    }
  }, 60000);
});
