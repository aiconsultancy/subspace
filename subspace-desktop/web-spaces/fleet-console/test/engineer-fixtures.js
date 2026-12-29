// Synthetic Engineer status documents (SUB-DOC-11 §5) in the shape
// subspace-installer/lib/engineer_status_publish.py builds, version 1. Fictional
// fleets, commits and decision identifiers only.

const AT = 1_795_000_000;
const COMMIT = { old: "a".repeat(40), next: "b".repeat(40), api: "c".repeat(40) };

function document(fields = {}) {
  return {
    version: 1,
    at: AT,
    error: null,
    fleet: "fleet-a",
    components: {
      "subspace-api": { running: COMMIT.old, desired: COMMIT.old, proposed: null, drift: "none" },
      stargate: { running: COMMIT.api, desired: COMMIT.api, proposed: null, drift: "none" },
    },
    health: { state: "ok", at: AT - 60, ok: true, failing: [] },
    activeRun: null,
    lastRun: { id: 3, key: "d".repeat(64), state: "verified", failure: null, at: AT - 3600 },
    recent: [],
    releaseHolds: [],
    window: { open: true, next: null },
    paused: null,
    pendingDecisions: [],
    rollout: null,
    nextUpdate: null,
    reports: { queued: 0, uncertain: 0 },
    redacted: 0,
    truncated: false,
    ...fields,
  };
}

const proposed = {
  "subspace-api": { running: COMMIT.old, desired: COMMIT.old, proposed: COMMIT.next, drift: "none" },
  stargate: { running: COMMIT.api, desired: COMMIT.api, proposed: null, drift: "none" },
};

/** Each fixture is the value of V1Fleet.engineer; `omit` leaves the field out. */
export const ENGINEER_FIXTURES = {
  absent: { omit: true },
  unavailable: { value: null },
  invalidEnvelope: { value: { version: 1, error: "snapshot-invalid" } },
  snapshotUnavailable: { value: document({ error: "snapshot-unavailable", health: { state: "unknown", at: null, ok: null, failing: [] } }) },
  unsupportedVersion: { value: { version: 2, health: { state: "ok", ok: true } } },
  notAnObject: { value: ["healthy"] },
  healthy: { value: document() },
  failingWithoutLabels: { value: document({ health: { state: "failing", at: AT - 30, ok: false, failing: [] } }) },
  staleHealth: { value: document({ health: { state: "stale", at: AT - 86_400, ok: null, failing: [] } }) },
  nullHealth: { value: document({ health: { state: "ok", at: AT, ok: null, failing: [] } }) },
  canaryRunning: {
    value: document({
      components: proposed,
      health: { state: "unknown", at: null, ok: null, failing: [] },
      activeRun: { id: 4, key: "e".repeat(64), state: "applying", since: AT - 120 },
      rollout: { key: "f".repeat(64), state: "canary-deploy", wave: 0, role: "coordinator",
        targets: [{ target: "fleet-a", state: "deploying" }, { target: "fleet-b", state: "pending" }] },
      nextUpdate: { plan: "plan-7", state: "ready" },
    }),
  },
  canaryHalted: {
    value: document({
      components: { ...proposed, "subspace-api": { ...proposed["subspace-api"], drift: "drift" } },
      health: { state: "failing", at: AT - 30, ok: false, failing: ["api"] },
      lastRun: { id: 4, key: "e".repeat(64), state: "failed", failure: "health", at: AT - 60 },
      rollout: { key: "f".repeat(64), state: "halted", wave: 0, role: "coordinator",
        targets: [{ target: "fleet-a", state: "failed" }, { target: "fleet-b", state: "pending" }] },
    }),
  },
  deferredWithChoice: {
    value: document({
      components: proposed,
      paused: { by: "control", until: null },
      pendingDecisions: ["D-00042-SUB"],
      rollout: { key: "f".repeat(64), state: "deferred", wave: 1, role: "member", targets: [{ target: "fleet-b", state: "pending" }] },
      nextUpdate: { plan: "plan-7", state: "ready" },
    }),
  },
  malformedFields: {
    value: document({ components: { api: "running" }, health: "ok", rollout: { targets: "fleet-a" }, pendingDecisions: [7, null] }),
  },
};

/** The fleet `base` with fixture `name`'s Engineer field. */
export function withEngineer(base, name) {
  const fixture = ENGINEER_FIXTURES[name];
  const fleet = { ...base };
  delete fleet.engineer;
  if (!fixture.omit) fleet.engineer = fixture.value;
  return fleet;
}
