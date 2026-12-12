// Business, the ship tier: the team with its tech lead, a card per engineer,
// and the standup: what the team finished, is doing, has next and needs
// someone to look at.

import { formatDuration } from "../../format.js";
import { captainLine, crewView, shipCounts, shipState, toneOf } from "../../model.js";
import { HALF_DAY_MS, standup } from "../../outcomes.js";
import { termsFor, wordsFor } from "../../universe.js";
import { GAP, card, columnsFor, contentBox, eyebrow, footRoom, gitLine, glyph, glyphBox, gridLayout, monoWidth } from "../board.js";
import { TEAM_COLUMNS, doneToday, officerCard } from "./group.js";
import { statusPill } from "./parts.js";

const ENGINEER_H = 116;
const ITEM_H = 76;
const SHOWN = 4;
export const STANDUP_COLUMNS = [[860, 4], [460, 2], [0, 1]];

function engineerCard(list, ctx, rect, ship, member) {
  const [x, y, w, h] = rect;
  const view = crewView(member);
  const id = `crew:${ship.id}:${view.id}`;
  const running = view.state === "running";
  card(list, rect, { r: 8, stroke: ctx.hover === id ? ["accent", 1] : running ? ["accent", 0.55] : [view.state === "uncertain" ? "orange" : "line", 1] });
  list.hit({ id, kind: "crew", ship: ship.id, crew: view.id, rect });
  glyph(list, "business", "crew", x + 22, y + 24, 18, [running ? "accent" : view.state === "idle" ? "muted" : toneOf(view.state), 1]);
  list.text(view.name, x + 40, y + 29, { size: 14, weight: 650, color: ["strong", 1], max: w - 52 });
  statusPill(list, ctx, x + 12, y + 56, id, view.state, { since: view.since, align: "left", max: w - 24 });
  list.text(view.branch ?? "no worktree yet", x + 12, y + 86, { size: 11.5, mono: true, color: [view.branch ? "fg" : "muted", 1], max: w - 24 });
  list.text(gitLine(view.git, view.pr) || " ", x + 12, y + h - 12, { size: 11, mono: true, color: ["muted", 1], max: w - 24 });
}

/** One standup entry: its issue or kind, who and when, and the task. */
function standupItem(list, ctx, rect, { task, member }, tone) {
  const [x, y, w, h] = rect;
  card(list, rect, { r: 6, fill: ["stage", 1], stroke: [tone === "red" ? "red" : "line", 1] });
  list.hit({ id: `standup:${task.id}`, kind: "recent", ref: task, rect });
  const key = ctx.issues?.taskIssue(task) ?? task.kind;
  const when = formatDuration(ctx.now - (task.finishedAt ?? task.startedAt ?? task.createdAt ?? ctx.now));
  list.text(key, x + 10, y + 18, { size: 11, mono: true, color: [tone === "red" ? "red" : "fg", 1], max: w * 0.45 });
  list.text(`${member.name} · ${when}`, x + w - 10, y + 18, { size: 10.5, mono: true, color: ["muted", 1], align: "right", max: w * 0.52 });
  list.text(task.summary, x + 10, y + 38, { size: 12, color: ["strong", 1], max: w - 20, lines: 2, lh: 16 });
}

/** The four standup columns with their entries, as many as fit; returns the bottom. */
function standupBoard(list, ctx, x, y, w, members) {
  const terms = termsFor("business");
  const board = standup(members, ctx.now, HALF_DAY_MS);
  const columns = [
    { word: terms.done, tone: "green", items: board.done },
    { word: terms.doing, tone: "accent", items: board.doing },
    { word: terms.next, tone: "yellow", items: board.next, count: board.queued },
    { word: terms.look, tone: "red", items: board.look, note: "Failed and unconfirmed tasks from the last 12 hours." },
  ];
  const cols = columnsFor(w - 32, STANDUP_COLUMNS);
  const heightOf = (i) => 30 + Math.max(1, Math.min(SHOWN, columns[i].items.length)) * (ITEM_H + 8) + (columns[i].items.length > SHOWN ? 18 : 0) + (columns[i].note ? 34 : 0);
  const grid = gridLayout(x + 16, y + 44, w - 32, columns.length, cols, 12, heightOf);
  card(list, [x, y, w, grid.bottom + 12 - y], { r: 8 });
  eyebrow(list, terms.standup, x + 16, y + 26, { color: ["fg", 1] });
  list.text("What the team finished, is doing, has next and needs you to look at.", x + 30 + monoWidth(terms.standup, 10), y + 26, { size: 12.5, color: ["muted", 1], max: w - 46 - monoWidth(terms.standup, 10) });
  columns.forEach((column, i) => {
    const [cx, cy, cw] = grid.rects[i];
    list.disk(cx + 4, cy + 8, 3.5, { fill: [column.tone, 1] });
    list.run([{ s: column.word, size: 12.5, weight: 600, color: ["strong", 1] }, { s: String(column.count ?? column.items.length), size: 11.5, weight: 500, mono: true, color: ["muted", 1] }], cx + 14, cy + 12, { gap: 6, max: cw - 14 });
    let iy = cy + 26;
    for (const item of column.items.slice(0, SHOWN)) {
      standupItem(list, ctx, [cx, iy, cw, ITEM_H], item, column.tone);
      iy += ITEM_H + 8;
    }
    if (!column.items.length) {
      card(list, [cx, iy, cw, ITEM_H], { r: 6, fill: null, stroke: ["line", 1], dash: [3, 4] });
      list.text("Nothing here", cx + cw / 2, iy + ITEM_H / 2 + 4, { size: 12, color: ["muted", 1], align: "center" });
      iy += ITEM_H + 8;
    }
    if (column.items.length > SHOWN) {
      list.text(`+ ${column.items.length - SHOWN} more`, cx + 2, iy + 8, { size: 11.5, mono: true, color: ["muted", 1] });
      iy += 18;
    }
    if (column.note) list.text(column.note, cx + 2, iy + 10, { size: 11.5, color: ["muted", 1], max: cw - 4, lines: 2, lh: 15 });
  });
  return grid.bottom + 12;
}

/** The ship tier. */
export function teamTier(list, ctx, ship) {
  const words = wordsFor("business");
  const box = contentBox(ctx.W);
  const detail = ctx.ships[ship.id];
  const members = ship.available ? (detail?.crewMembers ?? []) : [];
  const counts = shipCounts(ship, detail);
  const captain = ship.captain;
  const wide = box.w >= 760;
  const teamW = wide ? Math.min(300, box.w * 0.3) : box.w;
  const headH = 112;
  const teamRect = [box.x, box.y, teamW, headH];
  card(list, teamRect, { r: 8 });
  glyphBox(list, "business", "captain", box.x + 16, box.y + 16, 40, "blue", 8);
  eyebrow(list, `${words.ship} · ${ctx.title ?? ctx.fleet.name}`, box.x + 68, box.y + 30, { max: teamW - 84 });
  list.text(ship.name, box.x + 68, box.y + 54, { size: 22, weight: 700, color: ["strong", 1], max: teamW - 84 });
  const facts = [["Transport", captain.transport ?? "—"], ["Backend", captain.backend ?? "—"], [termsFor("business").today, doneToday(members, ctx.now)]];
  facts.forEach(([label, value], i) => {
    const fx = box.x + 16 + i * ((teamW - 32) / 3);
    eyebrow(list, label, fx, box.y + 82, { max: (teamW - 32) / 3 - 6 });
    list.text(value, fx, box.y + 100, { size: 12, mono: true, color: ["strong", 1], max: (teamW - 32) / 3 - 6 });
  });
  const leadRect = wide ? [box.x + teamW + 16, box.y, box.w - teamW - 16, headH] : [box.x, box.y + headH + GAP, box.w, headH];
  officerCard(list, ctx, leadRect, { id: `captain:${ship.id}`, role: "captain", label: words.captain, person: captain, line: [captain.model ?? captain.backend, captain.transport, captainLine(captain, counts.busy)].filter(Boolean).join(" · "), hit: { kind: "captain", ship: ship.id } });
  let y = leadRect[1] + headH + 16;
  if (!ship.available) {
    card(list, [box.x, y, box.w, 64], { r: 8, stroke: ["red", 1] });
    statusPill(list, ctx, box.x + box.w - 16, y + 22, `ship:${ship.id}`, shipState(ship, detail));
    list.text(ship.error ?? "No answer from the gateway", box.x + 16, y + 44, { size: 13, color: ["red", 1], max: box.w - 32 });
    list.extent = y + 64 + footRoom(ctx);
    return;
  }
  const grid = gridLayout(box.x, y, box.w, members.length, columnsFor(box.w, TEAM_COLUMNS), 12, () => ENGINEER_H);
  members.forEach((member, i) => engineerCard(list, ctx, grid.rects[i], ship, member));
  if (!members.length) list.text(detail ? `No ${words.crew.toLowerCase()}` : "Reading the team…", box.x, y + 20, { size: 12.5, color: ["muted", 1] });
  y = (members.length ? grid.bottom : y + 30) + 16;
  const bottom = standupBoard(list, ctx, box.x, y, box.w, members);
  list.extent = bottom + footRoom(ctx);
}
