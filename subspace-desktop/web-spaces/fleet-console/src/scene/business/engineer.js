// Business, the crew tier: the engineer, the current task, the pull request,
// issue and what is up next, the worklog of the last day per project, and
// the finished tasks as a table.

import { formatDuration } from "../../format.js";
import { crewView, labelOf, taskTook, toneOf } from "../../model.js";
import { DAY_MS, currentTasks, outcomesBetween, outcomesOf, spans } from "../../outcomes.js";
import { termsFor, wordsFor } from "../../universe.js";
import { GAP, card, columnsFor, contentBox, eyebrow, footRoom, glyphBox, gridLayout, monoWidth, prTone, subagentText, timeline, timelineHeight } from "../board.js";
import { statusPill } from "./parts.js";

const HEAD_H = 92;
const TRIO_H = 132;
const ROW_H = 28;

function header(list, ctx, rect, ship, view) {
  const [x, y, w, h] = rect;
  const words = wordsFor("business");
  card(list, rect, { r: 8 });
  glyphBox(list, "business", "crew", x + 16, y + 16, 44, view.state === "running" ? "accent" : "muted", 9);
  eyebrow(list, `${words.runner} · ${words.ship} ${ship.name}`, x + 72, y + 32, { max: w * 0.45 });
  list.text(view.name, x + 72, y + 60, { size: 22, weight: 700, color: ["strong", 1], max: w * 0.45 });
  const facts = [["Model", view.model ?? "—"], ["Backend", view.backend ?? "—"], ["Projects", String(view.contexts.length)], [words.captain, ship.captain.name]];
  if (w < 700) return;
  const fx = x + w * 0.5;
  const fw = (w * 0.5 - 16) / facts.length;
  facts.forEach(([label, value], i) => {
    eyebrow(list, label, fx + i * fw, y + h / 2 - 6, { max: fw - 8 });
    list.text(value, fx + i * fw, y + h / 2 + 14, { size: 12.5, mono: true, color: ["strong", 1], max: fw - 8 });
  });
}

function currentCard(list, ctx, rect, ship, view) {
  const [x, y, w, h] = rect;
  const terms = termsFor("business");
  const id = `crew:${ship.id}:${view.id}`;
  card(list, rect, { r: 8, stroke: [view.state === "running" ? "accent" : "line", 1] });
  eyebrow(list, terms.current, x + 16, y + 26);
  statusPill(list, ctx, x + w - 16, y + 22, id, view.state, { since: view.since });
  const task = view.task;
  list.text(task ? task.summary : view.lastOutcome ? `Last: ${view.lastOutcome.summary}` : "No task yet", x + 16, y + 52, { size: 14, color: ["strong", 1], max: w - 32, lines: 2, lh: 19 });
  const detail = [task?.phase, task?.progress].filter(Boolean).join(" · ");
  if (detail) list.text(detail, x + 16, y + h - 16, { size: 11.5, mono: true, color: ["accent", 1], max: w - 32 });
}

function prCard(list, ctx, rect, view) {
  const [x, y, w] = rect;
  card(list, rect, { r: 8 });
  eyebrow(list, "Pull request", x + 16, y + 26);
  const pr = view.pr;
  if (!pr) {
    list.text("No pull request", x + 16, y + 52, { size: 13, color: ["muted", 1], max: w - 32 });
  } else {
    const tone = prTone(pr.state);
    list.pill(pr.checks === "none" ? pr.state : `${pr.state} · checks ${pr.checks}`, x + w - 16, y + 22, { size: 11, h: 20, color: [tone, 1], bg: [tone, 0.14], align: "right", max: 180 });
    list.text(`#${pr.number} · ${pr.title}`, x + 16, y + 52, { size: 13, color: ["strong", 1], max: w - 32, lines: 2, lh: 17 });
  }
  list.text(view.branch ?? "no worktree yet", x + 16, y + 96, { size: 11.5, mono: true, color: [view.branch ? "fg" : "muted", 1], max: w - 32 });
  const git = view.git;
  if (git) list.text(`+${git.ahead} ahead · ${git.behind} behind · ${git.changedFiles} file${git.changedFiles === 1 ? "" : "s"}`, x + 16, y + 116, { size: 11, mono: true, color: ["muted", 1], max: w - 32 });
}

function issueCard(list, ctx, rect, member) {
  const [x, y, w] = rect;
  card(list, rect, { r: 8 });
  eyebrow(list, termsFor("business").scene, x + 16, y + 26);
  const issue = ctx.issues?.issueFor(member) ?? null;
  if (!issue) {
    list.text("No issue named in the work", x + 16, y + 52, { size: 13, color: ["muted", 1], max: w - 32 });
    return;
  }
  if (issue.state) list.pill(issue.state, x + w - 16, y + 22, { size: 11, h: 20, color: [issue.tone, 1], bg: [issue.tone, 0.14], align: "right", max: 140 });
  list.text(issue.id, x + 16, y + 52, { size: 13, mono: true, color: ["fg", 1] });
  if (issue.title) list.text(issue.title, x + 16, y + 74, { size: 13, color: ["strong", 1], max: w - 32, lines: 2, lh: 17 });
}

function nextCard(list, ctx, rect, view) {
  const [x, y, w] = rect;
  const terms = termsFor("business");
  card(list, rect, { r: 8, stroke: [view.queuedCount ? "yellow" : "line", 1], dash: view.queuedCount ? [4, 3] : null });
  eyebrow(list, terms.next, x + 16, y + 26);
  list.text(`${view.queuedCount} waiting`, x + w - 16, y + 26, { size: 11.5, mono: true, color: [view.queuedCount ? "yellow" : "muted", 1], align: "right" });
  list.text(view.queued[0]?.summary ?? "Nothing waiting", x + 16, y + 52, { size: 13, color: [view.queued[0] ? "strong" : "muted", 1], max: w - 32, lines: 2, lh: 17 });
  const helpers = `${terms.subagents} · ${view.subagents.length}`;
  eyebrow(list, helpers, x + 16, y + 104);
  let cx = x + 28 + monoWidth(helpers, 10);
  view.subagents.forEach((sub, i) => {
    const text = subagentText(sub, ctx.now);
    const cw = monoWidth(text, 11) + 20;
    if (cx + cw > x + w - 16) return;
    list.rrect(cx, y + 90, cw, 22, 11, { stroke: ["accent", 1] });
    list.text(text, cx + 10, y + 105, { size: 11, mono: true, color: ["accent", 1] });
    list.hit({ id: `sub:${i}`, kind: "sub", name: sub.title, rect: [cx, y + 90, cw, 22] });
    cx += cw + 6;
  });
}

/** The worklog: one lane per project over the last 24 hours. Returns the bottom. */
function worklog(list, ctx, x, y, w, member, view) {
  const from = ctx.now - DAY_MS;
  const entries = [...outcomesBetween(member, from, ctx.now), ...currentTasks(member)];
  const projects = view.contexts.map((context) => context.project);
  const rows = projects.map((project) => ({ label: project ?? "Default project", spans: spans(entries.filter((entry) => entry.project === project), from, ctx.now) }));
  const h = 46 + timelineHeight(rows.length);
  card(list, [x, y, w, h], { r: 8 });
  eyebrow(list, termsFor("business").worklog, x + 16, y + 24, { color: ["fg", 1] });
  list.text("Tasks per project, last 24 hours", x + 30 + monoWidth(termsFor("business").worklog, 10), y + 24, { size: 12.5, color: ["muted", 1], max: w - 140 });
  timeline(list, x + 16, y + 38, w - 32, rows, { from, to: ctx.now, labelW: Math.min(120, w * 0.22), quarters: true, ticks: ["−24h", "−18h", "−12h", "−6h", "now"] });
  return y + h;
}

/** The finished tasks as a table, newest first. Narrow tables drop the project and finish columns. */
function taskTable(list, ctx, x, y, w, member) {
  const rows = outcomesOf(member);
  const wide = w >= 620;
  const cols = wide ? [["Task", 0.46], ["Project", 0.18], ["Result", 0.14], ["Took", 0.1], ["Finished", 0.12]] : [["Task", 0.6], ["Result", 0.24], ["Took", 0.16]];
  const h = 52 + Math.max(1, rows.length) * ROW_H;
  card(list, [x, y, w, h], { r: 8 });
  let cx = x + 16;
  const iw = w - 32;
  const starts = cols.map(([label, share]) => {
    const start = cx;
    eyebrow(list, label, cx, y + 28, { max: share * iw - 8 });
    cx += share * iw;
    return [start, share * iw - 10];
  });
  list.segment(x + 1, y + 40, x + w - 1, y + 40, ["line", 1]);
  if (!rows.length) list.text("No finished tasks yet.", x + 16, y + 62, { size: 12.5, color: ["muted", 1] });
  rows.forEach(({ task, project }, i) => {
    const ry = y + 44 + i * ROW_H;
    list.hit({ id: `row:${task.id}`, kind: "recent", ref: task, rect: [x + 1, ry, w - 2, ROW_H] });
    const took = taskTook(task);
    const end = task.finishedAt ?? task.updatedAt;
    const cells = wide
      ? [[task.summary, "strong", false], [project ?? "—", "fg", true], [labelOf(task.status), toneOf(task.status), true], [took === null ? "—" : formatDuration(took), "muted", true], [Number.isFinite(end) ? `${formatDuration(ctx.now - end)} ago` : "—", "muted", true]]
      : [[task.summary, "strong", false], [labelOf(task.status), toneOf(task.status), true], [took === null ? "—" : formatDuration(took), "muted", true]];
    cells.forEach(([text, tone, mono], c) => list.text(text, starts[c][0], ry + 18, { size: mono ? 11.5 : 12.5, mono, color: [tone, 1], max: starts[c][1] }));
    if (i) list.segment(x + 12, ry, x + w - 12, ry, ["line", 0.6]);
  });
  return y + h;
}

/** The crew tier. */
export function engineerTier(list, ctx, ship, member) {
  const view = crewView(member);
  const box = contentBox(ctx.W);
  header(list, ctx, [box.x, box.y, box.w, HEAD_H], ship, view);
  let y = box.y + HEAD_H + GAP;
  currentCard(list, ctx, [box.x, y, box.w, 104], ship, view);
  y += 104 + GAP;
  const trio = gridLayout(box.x, y, box.w, 3, columnsFor(box.w, [[820, 3], [0, 1]]), 12, () => TRIO_H);
  prCard(list, ctx, trio.rects[0], view);
  issueCard(list, ctx, trio.rects[1], member);
  nextCard(list, ctx, trio.rects[2], view);
  y = worklog(list, ctx, box.x, trio.bottom + GAP, box.w, member, view) + GAP;
  list.extent = taskTable(list, ctx, box.x, y, box.w, member) + footRoom(ctx);
}
