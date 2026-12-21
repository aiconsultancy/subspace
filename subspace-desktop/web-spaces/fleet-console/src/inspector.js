// The inspector beside the map: one panel per tier, built as escaped HTML
// strings from the fleet state. Pure, so tests can render panels in Node.

import { formatBytes, formatDuration, formatLoad, formatPercent, formatUptime, plural } from "./format.js";
import { allCrew, captainLine, crewView, featureRows, idleWatch, labelOf, lookup, shipCounts, shipState, taskTook } from "./model.js";
import { avatar, BRANCH_ICON, chip, esc, goAttrs, issueTiles, since } from "./html.js";
import { canViewDiff, diffsEnabled } from "./diff.js";
import { taskText, taskTooltip } from "./task-text.js";
import { countText, doneSince, startOfDay } from "./outcomes.js";
import { isSpace, statusWord, universeOf } from "./universe.js";
import { engineerSection } from "./engineer.js";

/** A panel section: its heading (none when `title` is null) and count, with `cls` added to its class. Empty without a body. */
const section = (title, body, count, cls = "") =>
  body
    ? `<section class="sec${cls ? ` ${cls}` : ""}">${title === null ? "" : `<h3>${esc(title)}${count !== undefined ? ` <span class="n">${esc(count)}</span>` : ""}</h3>`}${body}</section>`
    : "";

const meter = (fraction, tone = "accent") =>
  `<span class="meter t-${tone}" role="img" aria-label="${esc(formatPercent(fraction))}"><i style="--f:${Math.max(0, Math.min(1, Number(fraction) || 0)).toFixed(3)}"></i></span>`;

function header(eyebrow, title, meta) {
  return `<header class="ihead"><p class="eyebrow">${esc(eyebrow)}</p><h2 tabindex="-1">${esc(title)}</h2>${meta ? `<p class="meta mono">${esc(meta)}</p>` : ""}</header>`;
}

/**
 * The width a ship row's crew bar may take, in CSS pixels. Within it a ship
 * row keeps room for its name at the inspector's narrowest, so it never
 * scrolls sideways. The bar carries it, and its board's mark size
 * (`crewMark` in the universe registry), as custom properties the
 * stylesheet reads.
 */
export const CREWBAR_BUDGET = 84;

/** How many marks of a board's `crewMark` size fit the crew bar's budget. */
export const marksThatFit = ({ w, gap }) => Math.floor((CREWBAR_BUDGET + gap) / (w + gap));

/** The crew bar's sizes as inline custom properties. */
const barStyle = ({ w, h, gap, r }) => `--bar:${CREWBAR_BUDGET}px;--mark-w:${w}px;--mark-h:${h}px;--mark-gap:${gap}px;--mark-r:${r}px`;

const BAR_ORDER = ["running", "uncertain", "queued", "idle"];

/**
 * A ship row's crew on a board: a mark per member while they fit the
 * budget, else one bar the budget wide, split by state in proportion.
 */
export function crewBar(universe, members) {
  const mark = universeOf(universe).board.crewMark;
  if (members.length <= marksThatFit(mark)) {
    return `<span class="crewbar" style="${barStyle(mark)}" aria-hidden="true">${members.map((member) => `<i class="s-${esc(member.activity)}"></i>`).join("")}</span>`;
  }
  const counts = new Map();
  for (const member of members) {
    const state = BAR_ORDER.includes(member.activity) ? member.activity : "other";
    counts.set(state, (counts.get(state) ?? 0) + 1);
  }
  const parts = [...BAR_ORDER, "other"].filter((state) => counts.get(state)).map((state) => `<i class="s-${state}" style="flex-grow:${counts.get(state)}"></i>`);
  return `<span class="crewbar sum" style="${barStyle(mark)}" aria-hidden="true">${parts.join("")}</span>`;
}

/** A ship's row: on the map its state dot and a busy meter; on a board its captain and its crew bar. */
function shipRow(model, ship) {
  const detail = model.ships[ship.id];
  const state = shipState(ship, detail);
  const counts = shipCounts(ship, detail);
  const right = ship.available
    ? `${isSpace(model.universe) ? meter(counts.people ? counts.busy / counts.people : 0) : crewBar(model.universe, detail?.crewMembers ?? [])}<span class="tl">${counts.busy}/${counts.people}<em>busy</em></span>`
    : chip("unreachable", model.unavailableSince[ship.id], model.now, model.universe);
  const captain = ship.captain.name === ship.name ? "" : `<span class="sub">${universeOf(model.universe).words.captain} ${esc(ship.captain.name)}</span>`;
  const icon = isSpace(model.universe) ? `<span class="dot s-${esc(state)}"></span>` : avatar(ship.captain.name, state, "captain", model.universe);
  return `<li><button class="row" type="button" ${goAttrs({ level: 1, ship: ship.id })}>${icon}<span class="grow"><b>${esc(ship.name)}</b>${captain}</span>${right}</button></li>`;
}

function crewRow(model, ship, member, extra = "") {
  const view = crewView(member);
  const branch = view.branch ? `${BRANCH_ICON}${esc(view.branch)}` : "no branch yet";
  return `<li><button class="row" type="button" ${goAttrs({ level: 2, ship: ship.id, crew: member.id })}>${avatar(view.name, view.state, "crew", model.universe)}<span class="grow"><b>${esc(view.name)}${extra}</b><span class="sub mono">${branch}</span></span><span class="tl s-${esc(view.state)}">${since(view.since, model.now)}<em>${esc(statusWord(model.universe, view.state))}</em></span></button></li>`;
}

function featureList(features) {
  const rows = featureRows(features);
  if (!rows.length) return "";
  const items = rows
    .map((f) => {
      const changed = f.changed ? `<span class="flag" title="Stargate's default is ${f.defaultEnabled ? "on" : "off"}">default ${f.defaultEnabled ? "on" : "off"}</span>` : "";
      const value = f.value ? `<span class="tag">${esc(f.value)}</span>` : "";
      return `<li class="feature${f.enabled ? " on" : ""}"><span class="sw" aria-hidden="true"></span><span class="grow"><b>${esc(f.label)}</b><span class="sub mono">${esc(f.key)}</span></span>${value}${changed}<span class="state">${f.enabled ? "On" : "Off"}</span></li>`;
    })
    .join("");
  return `<ul class="features">${items}</ul>`;
}

function hostSection(model) {
  const { host } = model.fleet;
  const usage = host.cpu.usage;
  const used = Math.max(0, host.memory.totalBytes - host.memory.availableBytes);
  const memFraction = host.memory.totalBytes ? used / host.memory.totalBytes : 0;
  const tone = (fraction, warn, alarm) => (fraction > alarm ? "red" : fraction > warn ? "yellow" : "accent");
  const row = (label, value, fraction, detail, toneName, mono = false) =>
    `<li><span class="mhead"><span class="mlabel${mono ? " mono" : ""}" title="${esc(label)}">${esc(label)}</span><span class="mvalue">${value}</span></span>${meter(fraction, toneName)}<span class="mdetail">${detail}</span></li>`;
  const loadFraction = host.cpu.load[0] / Math.max(1, host.cpu.cores);
  const rows = [
    row("CPU", usage === null ? "Sampling…" : esc(formatPercent(usage)), usage ?? 0, `${host.cpu.cores} cores`, tone(usage ?? 0, 0.65, 0.85)),
    row("Load", esc(host.cpu.load[0].toFixed(2)), loadFraction, `<span class="mono">${esc(formatLoad(host.cpu.load))}</span> · 1, 5 and 15 min`, loadFraction > 1 ? "red" : "accent"),
    row("Memory", esc(formatPercent(memFraction)), memFraction, `${esc(formatBytes(used))} used of ${esc(formatBytes(host.memory.totalBytes))}`, tone(memFraction, 0.75, 0.9)),
    ...host.disks.map((disk) => {
      const diskUsed = Math.max(0, disk.totalBytes - disk.freeBytes);
      const fraction = disk.totalBytes ? diskUsed / disk.totalBytes : 0;
      return row(disk.path, esc(formatPercent(fraction)), fraction, `${esc(formatBytes(diskUsed))} used · ${esc(formatBytes(disk.freeBytes))} free of ${esc(formatBytes(disk.totalBytes))}`, tone(fraction, 0.8, 0.9), true);
    }),
  ];
  return section("Host", `<ul class="metrics">${rows.join("")}</ul>`);
}

function systemSection(model) {
  const { host, gateway } = model.fleet;
  const vmUptime = host.uptimeSec + Math.max(0, model.now - host.sampledAt) / 1000;
  const stargateUptime = Math.max(0, model.now - gateway.startedAt) / 1000;
  return section(
    "System",
    `<dl class="kv">
      <dt>VM uptime</dt><dd><span data-uptime="${Math.round(model.now - vmUptime * 1000)}">${esc(formatUptime(vmUptime))}</span></dd>
      <dt>Stargate uptime</dt><dd><span data-uptime="${Math.round(gateway.startedAt)}">${esc(formatUptime(stargateUptime))}</span></dd>
      <dt>Stargate</dt><dd class="mono">${esc(gateway.version)}</dd>
      <dt>OpenCode</dt><dd class="mono">${gateway.opencodeVersion ? esc(gateway.opencodeVersion) : '<span class="muted">Not connected</span>'}</dd>
      <dt>Bun</dt><dd class="mono">${esc(gateway.bunVersion)}</dd>
      <dt>Host</dt><dd class="mono">${esc(host.hostname)} · ${esc(host.platform)}/${esc(host.arch)}</dd>
    </dl>`,
  );
}

/**
 * The button that opens a crew member's diff for one project. Only when the
 * gateway serves diffs and the project's Git state was read without an error.
 */
export function diffButton(ship, member, context) {
  const project = context.project ?? "";
  return `<button class="btn diff-open" type="button" data-diff-ship="${esc(ship.id)}" data-diff-member="${esc(member.id)}" data-diff-project="${esc(project)}" aria-label="View diff of ${esc(context.project ?? "the default project")} for ${esc(member.name)}">View diff</button>`;
}

/** The button that opens an officer's Activity view; `id` is its registration ID. */
export function activityButton(officer, role) {
  return `<button class="btn act-open" type="button" data-activity="${esc(officer.id)}" data-activity-name="${esc(officer.name)}" data-activity-role="${esc(role)}" aria-label="Activity of ${esc(officer.name)}: turns, tool calls and replies">Activity</button>`;
}

function admiralSection(model) {
  const admiral = model.fleet.admiral;
  const role = universeOf(model.universe).words.admiral;
  if (!admiral) return section(role, `<p class="prog">No registration has the ${role.toLowerCase()} role.</p>`);
  const q = admiral.queue ?? {};
  return section(
    role,
    `<div class="who">${avatar(admiral.name, admiral.activity, "admiral", model.universe)}<span class="grow"><b>${esc(admiral.name)}</b><span class="sub mono">${esc(admiral.model ?? admiral.backend)} · ${esc(admiral.transport)}</span></span>${chip(admiral.activity, admiral.since, model.now, model.universe)}</div>
     <p class="prog">${esc(captainLine(admiral))}. Queue: ${(q.running ?? 0) + (q.responding ?? 0)} running · ${q.queued ?? 0} queued · ${q.done ?? 0} done${q.failed ? ` · ${q.failed} failed` : ""}.</p>
     <p class="act-entry">${activityButton(admiral, "rear_admiral")}</p>`,
  );
}

function issuesFor(model, entries) {
  if (!model.issues?.enabled) return [];
  const ids = [];
  for (const entry of entries) for (const id of model.issues.idsFor(entry.member)) if (!ids.includes(id)) ids.push(id);
  return ids;
}

/** What the universe's panels show, and in what order. */
const panelsOf = (model) => universeOf(model.universe).panels;

/** Crew who need a person to look: uncertain ones, named with their ship. */
function lookSection(model) {
  const uncertain = allCrew(model.fleet, model.ships).filter((entry) => entry.view.state === "uncertain");
  if (!uncertain.length) return "";
  const rows = uncertain.map(({ ship, member }) => crewRow(model, ship, member, ` <span class="sub inline">· ${esc(ship.name)}</span>`)).join("");
  return section(universeOf(model.universe).terms.look, `<ul class="rows">${rows}</ul>`, uncertain.length, "look");
}

export function fleetPanel(model, { title = null, after = "" } = {}) {
  const { fleet } = model;
  const panels = panelsOf(model);
  const words = universeOf(model.universe).words;
  const sections = {
    admiral: () => admiralSection(model),
    ships: () => section(words.ships, `<ul class="rows">${fleet.ships.map((ship) => shipRow(model, ship)).join("")}</ul>`, fleet.ships.length),
    look: () => lookSection(model),
    host: () => hostSection(model),
    system: () => systemSection(model),
    engineer: () => engineerSection(fleet, section),
    issues: () => {
      const ids = issuesFor(model, allCrew(fleet, model.ships).filter((entry) => entry.view.state !== "idle" && entry.view.state !== "unprovisioned"));
      return ids.length ? section("Issues in flight", issueTiles(ids, model.issues.get, model.issues.canOpen), ids.length) : "";
    },
    idle: () => {
      const idle = idleWatch(fleet, model.ships, 5);
      return idle.length ? section("Idle watch", `<ul class="rows">${idle.map(({ ship, member }) => crewRow(model, ship, member, ` <span class="sub inline">· ${esc(ship.name)}</span>`)).join("")}</ul>`) : "";
    },
    features: () => {
      const changed = featureRows(fleet.gateway.features).filter((f) => f.changed).length;
      return section("Feature flags", featureList(fleet.gateway.features), changed ? `${changed} changed` : fleet.gateway.features.length);
    },
  };
  return [
    header(panels.fleetEyebrow(words), title ?? fleet.name, `${title && title !== fleet.name ? `${fleet.name} · ` : ""}${fleet.host.hostname} · Stargate ${fleet.gateway.version}`) + after,
    ...panels.fleet.map((key) => sections[key]()),
  ].join("");
}

export function shipPanel(model, shipId) {
  const words = universeOf(model.universe).words;
  const panels = panelsOf(model);
  const heading = panels.shipEyebrow(words, model);
  const { ship, detail } = lookup(model.fleet, model.ships, { ship: shipId });
  if (!ship) return header(heading, `${words.ship} not found`, "");
  const state = ship.available ? ship.captain.activity : "unreachable";
  const counts = shipCounts(ship, detail);
  const q = ship.captain.queue ?? {};
  let html = header(heading, ship.name, `${ship.captain.transport} · ${ship.captain.backend}`);
  html += section(
    words.captain,
    `<div class="who">${avatar(ship.captain.name, state, "captain", model.universe)}<span class="grow"><b>${esc(ship.captain.name)}</b><span class="sub">${esc(ship.available ? captainLine(ship.captain, counts.busy) : "No answer from the gateway")}</span></span>${chip(state, ship.available ? ship.captain.since : model.unavailableSince[ship.id], model.now, model.universe)}</div>
     <p class="act-entry">${activityButton(ship.captain, "captain")}</p>`,
  );
  if (!ship.available) {
    const why = `<p><b>${words.crew} status unavailable.</b> ${esc(ship.error ?? `Stargate could not read this ${words.ship.toLowerCase()}'s ${words.crew.toLowerCase()}.`)} The console shows nothing it cannot read.</p>`;
    return html + section(null, why, undefined, "warn") + section(`${words.ship} features`, featureList(ship.features));
  }
  const terms = universeOf(model.universe).terms;
  const members = detail?.crewMembers ?? [];
  const cell = (value, label) => `<div><b>${esc(value)}</b><span>${esc(label)}</span></div>`;
  const sections = {
    queue: () => section(
      "Queue",
      `<div class="cells"><div><b>${q.queued ?? 0}</b><span>Queued</span></div><div><b>${(q.running ?? 0) + (q.responding ?? 0)}</b><span>Running</span></div><div><b>${q.done ?? 0}</b><span>Done</span></div></div>${q.failed ? `<p class="prog">${plural(q.failed, "failed job")}.</p>` : ""}`,
    ),
    tally: () => section(null, `<div class="cells">${cell(counts.queued, terms.waiting)}${cell(counts.busy, statusWord(model.universe, "running"))}${cell(countText(doneSince(model.universe, members, startOfDay(model.now), model.now)), terms.today)}</div>`),
    crew: () => detail
      ? section(words.crew, `<ul class="rows">${members.map((member) => crewRow(model, ship, member)).join("")}</ul>`, members.length)
      : section(words.crew, `<p class="prog">Reading ${words.crew.toLowerCase()}…</p>`),
    issues: () => {
      const ids = issuesFor(model, members.map((member) => ({ member })));
      return ids.length ? section(terms.issues, issueTiles(ids, model.issues.get, model.issues.canOpen), ids.length) : "";
    },
    features: () => section(`${words.ship} features`, featureList(ship.features)),
  };
  return html + panels.ship.map((key) => sections[key]()).join("");
}

function gitSection(view) {
  const git = view.git;
  if (!git) return section("Git", '<p class="prog">No checkout yet.</p>');
  if (git.error) return section("Git", `<p class="prog">Git state unavailable: ${esc(git.error)}</p>`);
  const ahead = git.ahead ?? "?";
  const behind = git.behind ?? "?";
  return section(
    "Git",
    `<dl class="kv">
      <dt>Branch</dt><dd class="mono">${git.branch ? `${BRANCH_ICON}${esc(git.branch)}` : "Detached HEAD"}</dd>
      <dt>Head</dt><dd class="mono">${esc(git.head ?? "—")}</dd>
      <dt>Base</dt><dd class="mono">${esc(git.base ?? "—")} · ${ahead} ahead · ${behind} behind</dd>
      <dt>Worktree</dt><dd>${git.changedFiles ? esc(plural(git.changedFiles, "changed file")) : git.changedFiles === 0 ? "Clean" : "—"}</dd>
      <dt>Repository</dt><dd class="mono">${esc(git.repository ?? "Not on GitHub")}</dd>
    </dl>`,
  );
}

function prSection(view) {
  const pr = view.pr;
  if (!pr) return view.git?.branch && view.git.branch !== "main" ? section("Pull request", '<p class="prog">None yet.</p>') : "";
  return section(
    "Pull request",
    `<p class="pr"><span class="mono">#${esc(pr.number)}</span> ${esc(pr.title)}</p><p class="prog">${esc(pr.state)} · checks <span class="ck-${esc(pr.checks)}">${esc(pr.checks)}</span></p>`,
  );
}

function recentList(model, view) {
  if (!view.recent.length) return '<ul class="plain"><li class="sub">None recorded yet</li></ul>';
  const items = view.recent
    .map((task) => {
      const took = taskTook(task);
      const end = task.finishedAt ?? task.updatedAt;
      return `<li><span class="dot s-${esc(task.status)}"></span><div class="grow">${taskText(task.summary, `recent:${task.id}`)}<span class="sub">${esc(labelOf(task.status))}${took !== null ? ` · took ${esc(formatDuration(took))}` : ""}${Number.isFinite(end) ? ` · ${since(end, model.now)} ago` : ""}</span></div></li>`;
    })
    .join("");
  return `<ul class="plain">${items}</ul>`;
}

export function crewPanel(model, shipId, memberId) {
  const panels = panelsOf(model);
  const words = universeOf(model.universe).words;
  const terms = universeOf(model.universe).terms;
  const { ship, member } = lookup(model.fleet, model.ships, { ship: shipId, crew: memberId });
  if (!ship || !member) return isSpace(model.universe) ? header("Crew · L3 · components", "Crew member not found", "") : header(words.runner, `${words.runner} not found`, "");
  const view = crewView(member);
  const ids = model.issues?.enabled ? model.issues.idsFor(member) : [];
  const outcome = !view.task && view.lastOutcome;
  const diffs = diffsEnabled(model.fleet);
  const sections = {
    live: () => view.task
      ? `<p class="note">${view.observed ? "Live status: observed. The worker reports this task in flight." : "Live status: not checked. Stored state does not prove a live run."}</p>`
      : "",
    current: () => section(terms.current, view.task
      ? `${taskText(view.task.summary, `task:${view.task.id}`)}<p class="prog"><span class="tag">${esc(view.task.phase || labelOf(view.task.status))}</span></p>${taskText(view.task.progress, `progress:${view.task.id}`)}`
      : '<p class="prog">No current task.</p>'),
    outcome: () => outcome ? section("Last outcome", `${taskText(outcome.summary, `outcome:${outcome.id}`)}<p class="prog"><span class="tag">${esc(labelOf(outcome.status))}</span></p>`) : "",
    issues: () => ids.length ? section(terms.issues, issueTiles(ids, model.issues.get, model.issues.canOpen), ids.length) : "",
    git: () => gitSection(view),
    pr: () => prSection(view),
    projects: () => section("Projects", `<ul class="plain">${view.contexts
      .map((context) => `<li><span class="dot s-${esc(context.activity)}"></span><span class="grow"><b>${esc(context.project ?? "default project")}</b><span class="sub mono">${esc(context.git?.branch ?? "no worktree yet")}${context.queuedCount ? ` · ${context.queuedCount} queued` : ""}${context.provisioned !== "ready" ? ` · ${esc(context.provisioned)}` : ""}</span></span>${canViewDiff(diffs, context) ? diffButton(ship, member, context) : ""}</li>`)
      .join("")}</ul>`, view.contexts.length),
    queued: () => {
      if (!view.queued.length) return "";
      const more = view.queuedCount - view.queued.length;
      return section(terms.queued, `<ol class="plain num">${view.queued.map((entry) => `<li>${taskText(entry.summary, `queued:${entry.id}`)}</li>`).join("")}</ol>${more > 0 ? `<p class="prog">and ${more} more</p>` : ""}`, view.queuedCount);
    },
    subagents: () => view.subagents.length
      ? section(terms.subagents, `<ul class="plain">${view.subagents
        .map((entry) => `<li><span class="dot t-magenta"></span><span class="grow"><span>${esc(entry.title)}</span>${Number.isFinite(entry.updatedAt) ? `<span class="sub">updated ${since(entry.updatedAt, model.now)} ago</span>` : ""}</span></li>`)
        .join("")}</ul>`, view.subagents.length)
      : "",
    recent: () => section(terms.recent, recentList(model, view)),
  };
  return [
    `<header class="ihead who-big">${avatar(view.name, view.state, "crew", model.universe)}<div><p class="eyebrow">${esc(panels.crewEyebrow(ship, words))}</p><h2 tabindex="-1">${esc(view.name)}</h2><p class="meta">${esc(panels.crewMeta(view, words))}</p></div></header>`,
    `<div class="statusline">${chip(view.state, view.since, model.now, model.universe)}<span class="sub mono">${esc(view.model ?? "default model")} · ${esc(view.backend)}</span></div>`,
    ...panels.crew.map((key) => sections[key]()),
  ].join("");
}

/** The tooltip for a hit region on the map. */
export function tooltip(model, hit) {
  const words = universeOf(model.universe).words;
  const terms = universeOf(model.universe).terms;
  const open = terms.open;
  const now = model.now;
  if (hit.kind === "ship") {
    const { ship, detail } = lookup(model.fleet, model.ships, { ship: hit.ship });
    if (!ship) return "";
    const counts = shipCounts(ship, detail);
    const line = ship.available ? `${words.captain} ${esc(ship.captain.name)} · ${counts.busy} of ${counts.people} busy` : esc(ship.error ?? "Unavailable");
    return `<b>${esc(ship.name)}</b><span>${line}</span><em>${open}</em>`;
  }
  if (hit.kind === "admiral") {
    const admiral = model.fleet.admiral;
    return admiral ? `<b>${words.admiral} ${esc(admiral.name)}</b><span>${esc(captainLine(admiral))} · ${esc(admiral.model ?? admiral.backend)}</span>` : "";
  }
  if (hit.kind === "captain") {
    const { ship } = lookup(model.fleet, model.ships, { ship: hit.ship });
    return ship ? `<b>${words.captain} ${esc(ship.captain.name)}</b><span>${esc(ship.available ? captainLine(ship.captain) : "No answer from the gateway")}</span>` : "";
  }
  if (hit.kind === "crew") {
    const { member } = lookup(model.fleet, model.ships, { ship: hit.ship, crew: hit.crew });
    if (!member) return "";
    const view = crewView(member);
    return `<b>${esc(view.name)}</b><span>${esc(statusWord(model.universe, view.state))} · ${esc(formatDuration(now - (view.since ?? now)))}${view.branch ? ` · ${esc(view.branch)}` : ""}</span>${view.task ? taskTooltip(view.task.summary) : ""}<em>${open}</em>`;
  }
  if (hit.kind === "ctx") {
    const context = hit.ref;
    return `<b>${esc(context.project ?? "default project")}</b><span class="mono">${esc(context.git?.branch ?? "no worktree yet")}</span>${taskTooltip(context.current?.summary ?? "No task")}`;
  }
  if (hit.kind === "sub") return `<b>${terms.subagent}</b><span>${esc(hit.name)}</span>`;
  if (hit.kind === "recent") {
    const task = hit.ref;
    const took = taskTook(task);
    const end = task.finishedAt ?? task.updatedAt;
    return `${taskTooltip(task.summary)}<span>${esc(labelOf(task.status))}${took !== null ? ` · took ${esc(formatDuration(took))}` : ""}${Number.isFinite(end) ? ` · ${esc(formatDuration(now - end))} ago` : ""}</span>`;
  }
  return "";
}
