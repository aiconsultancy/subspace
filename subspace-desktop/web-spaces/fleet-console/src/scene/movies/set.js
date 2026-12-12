// Movies, the ship tier: the set's slate and its actor's monitor, the
// storyboard with one shot per runner, and the Dailies per runner.

import { formatDuration } from "../../format.js";
import { captainLine, crewView, shipCounts, shipState, toneOf } from "../../model.js";
import { HALF_DAY_MS, countSince, countText, currentTasks, outcomesBetween, spans, startOfDay } from "../../outcomes.js";
import { statusWord, termsFor, wordsFor } from "../../universe.js";
import { GAP, card, columnsFor, contentBox, eyebrow, footRoom, gitLine, glyph, gridLayout, monoWidth } from "../board.js";
import { MONITOR_H, SIDE_W, dailies, lamp, monitor, slate } from "./parts.js";

const SHOT_H = 282;
const VIEWFINDER_H = 118;

/** A shot's big key and its line: the scene and task, the queue, or the last take. */
export function shotWords(ctx, member, view) {
  const issue = ctx.issues?.issueFor(member)?.id ?? null;
  const since = formatDuration(ctx.now - (view.since ?? ctx.now));
  const key = issue && view.task ? issue : view.state === "queued" ? `${view.queuedCount} queued` : `${statusWord("movies", view.state)} ${since}`;
  if (view.task) return { key, title: view.task.summary, phase: view.task.phase ?? "" };
  if (view.state === "queued" && view.queued[0]) return { key, title: `Next: ${view.queued[0].summary}`, phase: "" };
  return { key, title: view.lastOutcome ? `Last take: ${view.lastOutcome.summary}` : "No takes yet", phase: "" };
}

function corners(list, [x, y, w, h], tone) {
  const L = 12;
  for (const [cx, cy, sx, sy] of [[x + 6, y + 6, 1, 1], [x + w - 6, y + 6, -1, 1], [x + 6, y + h - 6, 1, -1], [x + w - 6, y + h - 6, -1, -1]]) {
    list.line([cx, cy + sy * L, cx, cy, cx + sx * L, cy], [tone, 1], 1.5);
  }
}

function drawShot(list, ctx, [x, y, w, h], ship, member, index) {
  const view = crewView(member);
  const id = `crew:${ship.id}:${view.id}`;
  const hot = ctx.hover === id;
  const running = view.state === "running";
  card(list, [x, y, w, h], { stroke: [hot || running ? "accent" : view.state === "uncertain" ? "orange" : "line", 1] });
  list.hit({ id, kind: "crew", ship: ship.id, crew: view.id, rect: [x, y, w, h] });
  eyebrow(list, `Shot ${index + 1}`, x + 12, y + 24);
  lamp(list, ctx, x + w - 10, y + 20, view.state);
  const vf = [x + 12, y + 40, w - 24, VIEWFINDER_H];
  card(list, vf, { fill: ["stage", 1], r: 4 });
  corners(list, vf, running ? "accent" : "hair");
  const words = shotWords(ctx, member, view);
  const tone = running ? "accent" : view.state === "idle" ? "fg" : toneOf(view.state);
  list.text(words.key, vf[0] + 16, vf[1] + 38, { size: 20, weight: 600, mono: true, color: [tone, 1], max: vf[2] - 32 });
  list.text(words.title, vf[0] + 16, vf[1] + 62, { size: 12.5, color: ["fg", 1], max: vf[2] - 32, lines: 2, lh: 17 });
  if (words.phase) list.text(words.phase, vf[0] + 16, vf[1] + VIEWFINDER_H - 14, { size: 11, mono: true, color: [running ? "accent" : "muted", 1], max: vf[2] - 32 });
  let ly = y + 40 + VIEWFINDER_H + 24;
  glyph(list, "movies", "crew", x + 21, ly - 4, 16, [running ? "accent" : "muted", 1]);
  list.text(view.name, x + 34, ly, { size: 13, weight: 600, color: ["strong", 1], max: w * 0.5 - 30 });
  list.text(view.model ?? view.backend, x + w - 12, ly, { size: 11, mono: true, color: ["muted", 1], align: "right", max: w * 0.5 - 8 });
  ly += 20;
  list.text(view.branch ?? "no worktree yet", x + 12, ly, { size: 11.5, mono: true, color: [view.branch ? "fg" : "muted", 1], max: w - 24 });
  ly += 17;
  list.text(gitLine(view.git, view.pr) || " ", x + 12, ly, { size: 11, mono: true, color: ["muted", 1], max: w - 24 });
  ly += 24;
  const terms = termsFor("movies");
  eyebrow(list, terms.recent, x + 12, ly);
  const squares = view.recent;
  const sx = x + 22 + monoWidth(terms.recent, 10);
  const fit = Math.max(0, Math.floor((x + w - 12 - sx) / 14));
  squares.slice(0, fit).forEach((task, i) => {
    const rect = [sx + i * 14, ly - 9, 10, 10];
    list.rrect(...rect, 1.5, { fill: [toneOf(task.status), 1] });
    list.hit({ id: `take:${view.id}:${task.id}`, kind: "recent", ref: task, rect: [rect[0] - 2, rect[1] - 2, 14, 14] });
  });
  if (!squares.length) list.text("none yet", sx, ly, { size: 11, mono: true, color: ["muted", 1] });
}

/** Today's takes across `members`, and how many of them failed (were abandoned). */
export function takesToday(members, now) {
  const from = startOfDay(now);
  const total = countSince(members, from, now);
  const failed = members.reduce((sum, member) => sum + outcomesBetween(member, from, now).filter(({ task }) => task.status === "abandoned").length, 0);
  return `${countText(total)}${failed ? ` · ${failed} failed` : ""}`;
}

/** The ship tier. */
export function setTier(list, ctx, ship, index, clap) {
  const words = wordsFor("movies");
  const box = contentBox(ctx.W);
  const detail = ctx.ships[ship.id];
  const members = ship.available ? (detail?.crewMembers ?? []) : [];
  const counts = shipCounts(ship, detail);
  const side = box.w >= 900 && ship.available;
  const slateW = side ? box.w - SIDE_W - GAP : box.w;
  const captain = ship.captain;
  const entries = [
    [words.fleet, ctx.title ?? ctx.fleet.name, { mono: false }],
    ["Transport", captain.transport ?? "—"],
    ["Backend", captain.backend ?? "—"],
    [words.crew, `${counts.busy} of ${counts.people} busy`],
    ["Queue", `${counts.queued} waiting`],
    [termsFor("movies").today, takesToday(members, ctx.now)],
  ];
  let y = slate(list, box.x, box.y, slateW, { label: `${words.ship} · Stage ${index + 1}`, title: ship.name, entries, clap, minH: side ? MONITOR_H : 0 });
  if (!ship.available) {
    card(list, [box.x, y + GAP, box.w, 64], { stroke: ["red", 1] });
    lamp(list, ctx, box.x + box.w - 14, y + GAP + 22, shipState(ship, detail));
    list.text(ship.error ?? "No answer from the gateway", box.x + 16, y + GAP + 44, { size: 13, color: ["red", 1], max: box.w - 32 });
    list.extent = y + GAP + 64 + footRoom(ctx);
    return;
  }
  const rect = side ? [box.x + slateW + GAP, box.y, SIDE_W, y - box.y] : [box.x, y + GAP, box.w, MONITOR_H];
  monitor(list, ctx, rect, { label: words.captain, role: "captain", person: captain, line: [captain.model ?? captain.backend, captainLine(captain, counts.busy)].filter(Boolean).join(" · "), hot: ctx.hover === `captain:${ship.id}` });
  list.hit({ id: `captain:${ship.id}`, kind: "captain", ship: ship.id, rect });
  if (!side) y = rect[1] + rect[3];
  y += GAP + 8;
  eyebrow(list, termsFor("movies").storyboard, box.x, y, { color: ["fg", 1] });
  list.text(`One panel per ${words.runner.toLowerCase()}. Open a panel to see the ${words.runner.toLowerCase()}'s reel.`, box.x + 18 + monoWidth(termsFor("movies").storyboard, 10), y, { size: 12.5, color: ["muted", 1], max: box.w - 120 });
  const cols = columnsFor(box.w, [[880, 4], [520, 2], [0, 1]]);
  const grid = gridLayout(box.x, y + 12, box.w, members.length, cols, 12, () => SHOT_H);
  members.forEach((member, i) => drawShot(list, ctx, grid.rects[i], ship, member, i));
  if (!members.length) list.text(detail ? `No ${words.crew.toLowerCase()}` : "Reading the set…", box.x, y + 34, { size: 12.5, color: ["muted", 1] });
  const from = ctx.now - HALF_DAY_MS;
  const lanes = members.map((member) => ({ label: member.name, spans: spans([...outcomesBetween(member, from, ctx.now), ...currentTasks(member)], from, ctx.now) }));
  const top = (members.length ? grid.bottom : y + 44) + GAP;
  const bottom = lanes.length ? dailies(list, ctx, box.x, top, box.w, lanes, `Takes on this ${words.ship.toLowerCase()}, last 12 hours`) : top;
  list.extent = bottom + footRoom(ctx);
}
