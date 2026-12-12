// Movies, the fleet tier: the production's slate and the director's
// monitor, a card per set with its actor and its runners on a strip of film,
// and the Dailies across the production.

import { formatDuration, formatUptime } from "../../format.js";
import { captainLine, crewView, shipCounts, shipState, toneOf } from "../../model.js";
import { HALF_DAY_MS, currentTasks, outcomesBetween, spans } from "../../outcomes.js";
import { crewCount, statusWord, UNIVERSES } from "../../universe.js";
import { END_PAD, GAP, card, columnsFor, contentBox, eyebrow, glyph, gridLayout, monoWidth } from "../board.js";
import { MONITOR_H, SIDE_W, dailies, filmStrip, frame, lamp, monitor, slate, stripLayout } from "./parts.js";

const MOVIES = UNIVERSES.movies;

const FRAME_H = 44;
const FRAME_MIN_W = 92;

/** "11 · 12 · 26": the slate's date, from the local clock. */
export function slateDate(time) {
  const date = new Date(time);
  const two = (n) => String(n).padStart(2, "0");
  return `${two(date.getDate())} · ${two(date.getMonth() + 1)} · ${two(date.getFullYear() % 100)}`;
}

/** What a runner's frame says under its name: the scene, the queue or the state, and its tone. */
export function runnerWhat(ctx, member, view) {
  if (view.state === "running") return { text: ctx.issues?.issueFor(member)?.id ?? statusWord("movies", "running"), tone: "accent" };
  if (view.state === "queued") return { text: `${view.queuedCount} queued`, tone: "yellow" };
  return { text: statusWord("movies", view.state), tone: view.state === "idle" ? "muted" : toneOf(view.state) };
}

/** The runners of a set as views, or null when its detail has not arrived. */
const runnersOf = (detail) => detail?.crewMembers.map((member) => ({ member, view: crewView(member) })) ?? null;

/** How tall a set card is at `width`. */
function setCardHeight(ship, detail, width) {
  if (!ship.available) return 112;
  const runners = runnersOf(detail);
  const strip = runners?.length ? stripLayout(0, 0, width - 24, runners.length, FRAME_H, FRAME_MIN_W, 4).h : 26;
  return 12 + 24 + 10 + 20 + 10 + strip + 10 + 16 + 10;
}

function drawSetCard(list, ctx, [x, y, w, h], ship, detail, index) {
  const words = MOVIES.words;
  const state = shipState(ship, detail);
  const id = `ship:${ship.id}`;
  const hot = ctx.hover === id;
  card(list, [x, y, w, h], { stroke: [hot ? "accent" : state === "uncertain" ? "orange" : ship.available ? "line" : "red", 1] });
  list.hit({ id, kind: "ship", ship: ship.id, rect: [x, y, w, h] });
  const left = lamp(list, ctx, x + w - 12, y + 24, state);
  const stage = `Stage ${index + 1}`;
  eyebrow(list, stage, x + 12, y + 29);
  const nameX = x + 22 + monoWidth(stage, 10);
  list.text(ship.name, nameX, y + 30, { size: 18, weight: 650, color: ["strong", 1], max: Math.max(20, left - nameX - 10) });
  if (!ship.available) {
    list.text(ship.error ?? "No answer from the gateway", x + 12, y + 62, { size: 12.5, color: ["red", 1], max: w - 24, lines: 2 });
    list.text(`${words.captain} ${ship.captain.name}`, x + 12, y + h - 16, { size: 12, color: ["muted", 1], max: w - 24 });
    return;
  }
  const captain = ship.captain;
  const counts = shipCounts(ship, detail);
  const running = captain.activity === "running";
  const actorY = y + 56;
  glyph(list, "movies", "captain", x + 21, actorY, 18, [running ? "accent" : "muted", 1]);
  list.run([{ s: captain.name, size: 13.5, weight: 500, color: ["strong", 1] }, { s: words.captain, size: 12.5, weight: 400, color: ["muted", 1] }], x + 36, actorY + 4.5, { max: w * 0.46 });
  const line = `${captainLine(captain, counts.busy)} · ${formatDuration(ctx.now - (captain.since ?? ctx.now))}`;
  list.text(line, x + w - 12, actorY + 4.5, { size: 11.5, mono: true, color: [running ? "accent" : "muted", 1], align: "right", max: w * 0.46 });
  const stripY = actorY + 20;
  const runners = runnersOf(detail);
  if (!runners?.length) {
    list.text(runners ? `No ${words.crew.toLowerCase()}` : "Reading the set…", x + 12, stripY + 16, { size: 12, color: ["muted", 1] });
  } else {
    const { rects } = filmStrip(list, x + 12, stripY, w - 24, runners.length, FRAME_H, FRAME_MIN_W, 4);
    runners.forEach(({ member, view }, i) => drawRunnerFrame(list, ctx, rects[i], ship, member, view));
  }
  const transport = captain.transport ? ` · on ${captain.transport}` : "";
  list.text(`${counts.busy} of ${crewCount(counts.people, "movies")} busy · ${counts.queued} queued${transport}`, x + 12, y + h - 14, { size: 12, color: ["muted", 1], max: w - 24 });
}

function drawRunnerFrame(list, ctx, rect, ship, member, view) {
  const [x, y, w, h] = rect;
  const id = `crew:${ship.id}:${view.id}`;
  frame(list, rect, view.state, ctx.hover === id);
  list.hit({ id, kind: "crew", ship: ship.id, crew: view.id, rect });
  list.text(view.name, x + 6, y + 16, { size: 11, weight: 600, color: ["strong", 1], max: w - 12 });
  const what = runnerWhat(ctx, member, view);
  const time = formatDuration(ctx.now - (view.since ?? ctx.now));
  list.text(time, x + w - 6, y + h - 8, { size: 10.5, mono: true, color: ["muted", 1], align: "right" });
  list.text(what.text, x + 6, y + h - 8, { size: 10.5, mono: true, color: [what.tone, 1], max: Math.max(10, w - 18 - time.length * 6.3) });
}

/** The Dailies' lanes: one per set, every runner's takes and what is rolling, over the last 12 hours. */
export function setLanes(fleet, ships, now) {
  const from = now - HALF_DAY_MS;
  return fleet.ships.map((ship) => {
    const members = ship.available ? (ships[ship.id]?.crewMembers ?? []) : [];
    return { label: ship.name, spans: spans(members.flatMap((member) => [...outcomesBetween(member, from, now), ...currentTasks(member)]), from, now) };
  });
}

/** The fleet tier: the slate and monitor, the sets, then the Dailies. */
export function productionTier(list, ctx, clap) {
  const fleet = ctx.fleet;
  const words = MOVIES.words;
  const box = contentBox(ctx.W);
  const side = box.w >= 900;
  const slateW = side ? box.w - SIDE_W - GAP : box.w;
  const admiral = fleet.admiral;
  const entries = [
    [words.admiral, admiral?.name ?? "—", { mono: false }],
    ["Host", fleet.host.hostname],
    ["Date", slateDate(ctx.clock ?? ctx.now)],
    ["Stargate", fleet.gateway.version],
    ["OpenCode", fleet.gateway.opencodeVersion ?? "—"],
    ["Up", formatUptime(fleet.host.uptimeSec)],
  ];
  let y = slate(list, box.x, box.y, slateW, { label: words.fleet, title: ctx.title ?? fleet.name, entries, clap, minH: side ? MONITOR_H : 0 });
  if (admiral) {
    const busy = fleet.ships.reduce((sum, ship) => sum + shipCounts(ship, ctx.ships[ship.id]).busy, 0);
    const rect = side ? [box.x + slateW + GAP, box.y, SIDE_W, y - box.y] : [box.x, y + GAP, box.w, MONITOR_H];
    monitor(list, ctx, rect, { label: MOVIES.terms.monitor, role: "admiral", person: admiral, line: [admiral.model ?? admiral.backend, admiral.transport, captainLine(admiral, busy)].filter(Boolean).join(" · "), hot: ctx.hover === "admiral" });
    list.hit({ id: "admiral", kind: "admiral", rect });
    if (!side) y = rect[1] + rect[3];
  }
  const cols = columnsFor(box.w, [[720, 2], [0, 1]]);
  const grid = gridLayout(box.x, y + GAP, box.w, fleet.ships.length, cols, 12, (i, w) => setCardHeight(fleet.ships[i], ctx.ships[fleet.ships[i].id], w));
  fleet.ships.forEach((ship, i) => drawSetCard(list, ctx, grid.rects[i], ship, ctx.ships[ship.id], i));
  const bottom = dailies(list, ctx, box.x, grid.bottom + GAP, box.w, setLanes(fleet, ctx.ships, ctx.now), `Takes across the ${words.fleet.toLowerCase()}, last 12 hours`, 72);
  list.extent = bottom + END_PAD;
}
