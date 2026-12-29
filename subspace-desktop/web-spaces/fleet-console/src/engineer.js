// The Engineer's status for a fleet (SUB-DOC-11 §5): the optional `engineer`
// field of V1Fleet, read and shown in the fleet inspector. Read-only: it binds
// no control and asks nothing of the gateway.
//
// The field is checked on its own and never makes the fleet invalid:
//
//   omitted              the gateway has no Engineer provider, or is older: no panel
//   null                 supported, but there is no snapshot: "unavailable"
//   {version: 1, error}  a document that says it could not read the snapshot
//   a version 1 document what subspace-installer/lib/engineer_status_publish.py builds
//
// Anything else is "invalid". Inside a document, a field out of its shape is
// shown as unknown, never as success, and nothing missing on the wire is
// inferred. Health reads as healthy only when the document says `state: "ok"`
// and `ok: true`; `ok: false` is failing even with no failing checks named.

import { esc } from "./html.js";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v) => (typeof v === "string" && v.length > 0 ? v : null);
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const list = (v) => (Array.isArray(v) ? v : []);
const oneOf = (values, v) => (values.includes(v) ? v : null);

export const HEALTH_STATES = ["ok", "failing", "stale", "unknown"];
export const DRIFTS = ["none", "drift", "unknown"];

/** How the fleet's `engineer` field reads: {kind: "absent" | "unavailable" | "invalid" | "status", status?}. */
export function engineerOf(fleet) {
  if (!isObj(fleet) || !Object.hasOwn(fleet, "engineer") || fleet.engineer === undefined) return { kind: "absent" };
  const doc = fleet.engineer;
  if (doc === null) return { kind: "unavailable" };
  if (!isObj(doc) || doc.version !== 1) return { kind: "invalid" };
  if (doc.error === "snapshot-unavailable") return { kind: "unavailable" };
  if (doc.error === "snapshot-invalid") return { kind: "invalid" };
  if (doc.error !== null && doc.error !== undefined) return { kind: "invalid" };
  return { kind: "status", status: statusOf(doc) };
}

/** The health as the document states it: healthy only for state ok with ok true. */
export function healthOf(health) {
  if (!isObj(health)) return { state: "unknown", failing: [], at: null };
  const failing = list(health.failing).map(str).filter(Boolean);
  let state = oneOf(HEALTH_STATES, health.state) ?? "unknown";
  if (health.ok === false) state = "failing";
  else if (state === "ok" && health.ok !== true) state = "unknown";
  else if (state === "failing" && health.ok === true) state = "unknown";
  return { state, failing, at: num(health.at) };
}

function run(value) {
  if (!isObj(value)) return null;
  return { key: str(value.key), state: str(value.state), failure: str(value.failure) };
}

function statusOf(doc) {
  const components = isObj(doc.components)
    ? Object.entries(doc.components).map(([name, c]) => ({
        name,
        running: isObj(c) ? str(c.running) : null,
        proposed: isObj(c) ? str(c.proposed) : null,
        drift: (isObj(c) ? oneOf(DRIFTS, c.drift) : null) ?? "unknown",
      }))
    : [];
  const rollout = isObj(doc.rollout)
    ? {
        key: str(doc.rollout.key),
        state: str(doc.rollout.state),
        wave: Number.isSafeInteger(doc.rollout.wave) && doc.rollout.wave >= 0 ? doc.rollout.wave : null,
        role: str(doc.rollout.role),
        targets: list(doc.rollout.targets)
          .filter(isObj)
          .map((t) => ({ target: str(t.target), state: str(t.state) }))
          .filter((t) => t.target),
      }
    : null;
  const paused = isObj(doc.paused) ? { by: oneOf(["control", "window"], doc.paused.by), until: num(doc.paused.until) } : null;
  const next = isObj(doc.nextUpdate) ? { key: str(doc.nextUpdate.plan), state: str(doc.nextUpdate.state), failure: null } : null;
  return {
    components,
    health: healthOf(doc.health),
    active: doc.activeRun === null ? null : run(doc.activeRun) ?? {},
    last: doc.lastRun === null ? null : run(doc.lastRun) ?? {},
    next: doc.nextUpdate === null ? null : next ?? {},
    rollout,
    paused,
    pending: list(doc.pendingDecisions).map(str).filter(Boolean),
  };
}

const short = (commit) => (commit ? commit.slice(0, 12) : null);
const tag = (text, tone) => `<span class="tag${tone ? ` tone t-${tone}` : ""}">${esc(text)}</span>`;
const unknown = '<span class="muted">Unknown</span>';

const HEALTH = {
  ok: ["Healthy", "green"],
  failing: ["Failing", "red"],
  stale: ["Not checked recently", "yellow"],
  unknown: ["Unknown", "muted"],
};

function healthLine({ state, failing }) {
  const [label, tone] = HEALTH[state];
  const named = state === "failing" && failing.length ? ` <span class="sub inline">${esc(failing.join(", "))}</span>` : "";
  return `${tag(label, tone)}${named}`;
}

function componentRows(components) {
  if (!components.length) return "";
  const rows = components.map(({ name, running, proposed, drift }) => {
    const change = proposed && proposed !== running ? ` → <span class="mono">${esc(short(proposed))}</span>` : "";
    const driftTag = drift === "drift" ? ` ${tag("Drift", "yellow")}` : drift === "unknown" ? ` ${tag("Drift unknown", "muted")}` : "";
    return `<dt>${esc(name)}</dt><dd>${running ? `<span class="mono">${esc(short(running))}</span>` : unknown}${change}${driftTag}</dd>`;
  });
  return `<p class="prog muted">Revisions: running → proposed</p><dl class="kv">${rows.join("")}</dl>`;
}

function workLine(label, value) {
  if (!value) return `<dt>${esc(label)}</dt><dd><span class="muted">None</span></dd>`;
  const parts = [value.state ? tag(value.state) : unknown, value.key ? `<span class="mono">${esc(short(value.key))}</span>` : ""];
  if (value.failure) parts.push(`<span class="sub inline">${esc(value.failure)} failure</span>`);
  return `<dt>${esc(label)}</dt><dd>${parts.filter(Boolean).join(" ")}</dd>`;
}

function rolloutBlock(rollout) {
  if (!rollout) return "";
  const meta = [rollout.state ? tag(rollout.state) : unknown, rollout.wave !== null ? `wave ${esc(rollout.wave + 1)}` : "", rollout.role ? esc(rollout.role) : ""]
    .filter(Boolean)
    .join(" · ");
  const targets = rollout.targets.length
    ? `<dl class="kv">${rollout.targets.map((t) => `<dt>${esc(t.target)}</dt><dd>${t.state ? tag(t.state, t.state === "failed" ? "red" : null) : unknown}</dd>`).join("")}</dl>`
    : "";
  return `<p class="prog">Rollout ${meta}</p>${targets}`;
}

function pausedLine(paused, pending) {
  if (!paused && !pending.length) return "";
  const why = paused?.by === "control" ? "Deferred by an operator" : paused?.by === "window" ? "Waiting for the maintenance window" : paused ? "Paused" : "";
  const choice = pending.length ? `Waiting for a decision: <span class="mono">${pending.map(esc).join(", ")}</span>` : "";
  return `<p class="prog">${[why, choice].filter(Boolean).join(". ")}.</p>`;
}

/** The fleet inspector's Engineer section, or "" when the gateway sends no Engineer field. */
export function engineerSection(fleet, section) {
  const read = engineerOf(fleet);
  if (read.kind === "absent") return "";
  if (read.kind === "unavailable") return section("Engineer", '<p class="prog muted">Engineer status unavailable: no snapshot to show.</p>');
  if (read.kind === "invalid") return section("Engineer", '<p class="prog muted">Engineer status could not be read.</p>');
  const s = read.status;
  return section(
    "Engineer",
    `<dl class="kv"><dt>Health</dt><dd>${healthLine(s.health)}</dd>${workLine("Active", s.active)}${workLine("Next", s.next)}${s.last ? workLine("Last", s.last) : ""}</dl>
     ${pausedLine(s.paused, s.pending)}${rolloutBlock(s.rollout)}${componentRows(s.components)}`,
  );
}
