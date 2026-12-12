// Movies, the crew tier: the runner's slate and what is rolling, the reel of
// the last day's takes, a card per project, the stand-ins and the take log.

import { formatDuration } from "../../format.js";
import { crewView, labelOf, toneOf } from "../../model.js";
import { DAY_MS, outcomesBetween, outcomesOf, taskStart } from "../../outcomes.js";
import { termsFor, wordsFor } from "../../universe.js";
import { GAP, card, contentBox, eyebrow, footRoom, gitLine, monoWidth, subagentText, tookAgo } from "../board.js";
import { SIDE_W, filmStrip, frame, lamp, lampWord, slate } from "./parts.js";

const REEL_W = 330;
const LOG_H = 98;

/** The panel beside the slate: the take rolling now, else what is next or last. */
function nowPanel(list, ctx, [x, y, w, h], view) {
  const terms = termsFor("movies");
  const running = view.state === "running";
  list.rrect(x, y, w, h, 6, { fill: ["pane", 1], stroke: [running ? "accent" : "line", 1] });
  if (running) list.rrect(x, y, w, h, 6, { fill: ["accent", 0.09] });
  eyebrow(list, view.task ? terms.now : terms.current, x + 16, y + 26);
  lamp(list, ctx, x + w - 16, y + 22, view.state, { since: view.since, boxed: false, size: 11 });
  const task = view.task ?? (view.state === "queued" ? view.queued[0] : null);
  const title = task ? task.summary : view.lastOutcome ? `Last take: ${view.lastOutcome.summary}` : "Nothing rolling";
  list.text(title, x + 16, y + 50, { size: 14, color: ["strong", 1], max: w - 32, lines: 3, lh: 19 });
  if (view.task?.phase) list.text(view.task.phase, x + 16, y + h - (view.task.progress ? 34 : 16), { size: 11.5, mono: true, color: ["accent", 1], max: w - 32 });
  if (view.task?.progress) list.text(view.task.progress, x + 16, y + h - 16, { size: 11.5, color: ["muted", 1], max: w - 32 });
}

/** The reel: every take in the last 24 hours around a ring, newest at the top. */
function reel(list, ctx, cx, cy, size, member, view) {
  const k = size / REEL_W;
  const R = 150 * k;
  list.ring(cx, cy, R, ["line", 1], 10 * k);
  for (let i = 0; i < 24; i += 1) {
    const a = -Math.PI / 2 + (i * Math.PI) / 12;
    const r0 = R + 7 * k;
    const r1 = R + (i % 6 === 0 ? 13 : 10) * k;
    list.segment(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0, cx + Math.cos(a) * r1, cy + Math.sin(a) * r1, [i % 6 === 0 ? "muted" : "line", 1], 1);
  }
  const angle = (t) => -Math.PI / 2 - ((ctx.now - t) / DAY_MS) * Math.PI * 2;
  for (const { task } of outcomesBetween(member, ctx.now - DAY_MS, ctx.now)) {
    const a1 = angle(task.finishedAt ?? task.updatedAt ?? ctx.now);
    const a0 = Math.min(a1 - 0.04, angle(Math.max(ctx.now - DAY_MS, taskStart(task))));
    list.arc(cx, cy, R, a0, a1, [toneOf(task.status), 1], 8 * k);
    const mid = (a0 + a1) / 2;
    list.hit({ id: `reel:${task.id}`, kind: "recent", ref: task, x: cx + Math.cos(mid) * R, y: cy + Math.sin(mid) * R, r: 10 });
  }
  if (view.task) {
    const tone = view.state === "uncertain" ? "orange" : "accent";
    list.arc(cx, cy, R, Math.min(-Math.PI / 2 - 0.04, angle(Math.max(ctx.now - DAY_MS, taskStart(view.task)))), -Math.PI / 2, [tone, 1], 8 * k, { glow: [tone, 0.6] });
  }
  list.disk(cx, cy, 128 * k, { fill: ["pane", 1], stroke: ["line", 1] });
  list.ring(cx, cy, 122 * k, ["hair", 1], 1, { dash: [3, 5] });
  for (let i = 0; i < 5; i += 1) {
    const a = -Math.PI / 2 + (i * Math.PI * 2) / 5;
    list.disk(cx + Math.cos(a) * 86 * k, cy + Math.sin(a) * 86 * k, 16 * k, { fill: ["stage", 1], stroke: ["line", 1] });
  }
  const tone = view.state === "idle" ? "muted" : toneOf(view.state);
  list.disk(cx, cy, 44 * k, { fill: [tone, view.state === "running" ? 1 : 0.18], stroke: [tone, 1] });
  const ink = view.state === "running" ? "bg" : "strong";
  list.text(formatDuration(ctx.now - (view.since ?? ctx.now)), cx, cy + 2, { size: Math.max(12, 18 * k), weight: 700, mono: true, color: [ink, 1], align: "center" });
  list.text(lampWord(view.state), cx, cy + 16 * k + 4, { size: 9, mono: true, color: [ink, 0.9], align: "center", max: 80 * k });
  list.text("now", cx, cy - R - 18 * k, { size: 10, mono: true, color: ["accent", 1], align: "center" });
  list.text("−12h", cx, cy + R + 26 * k, { size: 10, mono: true, color: ["muted", 1], align: "center" });
}

/** How tall a project card is. */
const projectHeight = (context) => (context.current || context.queuedCount || context.queued.length ? 140 : 66);

function projectCard(list, ctx, [x, y, w, h], context, member) {
  const busy = projectHeight(context) > 66;
  const running = context.activity === "running";
  card(list, [x, y, w, h], { stroke: [running ? "accent" : context.activity === "uncertain" ? "orange" : "line", 1] });
  eyebrow(list, "Project", x + 14, y + 24);
  const left = lamp(list, ctx, x + w - 14, y + 20, context.activity, { boxed: false, since: running ? null : (member.idleSince ?? null) });
  list.text(context.project ?? "Default project", x + 76, y + 25, { size: 15, weight: 650, color: ["strong", 1], max: Math.max(20, left - x - 86) });
  const git = context.git;
  const pr = context.pullRequest;
  if (!busy) {
    const last = context.lastOutcome;
    const parts = [git?.branch ?? "no worktree yet", gitLine(git, null), last ? `last take ${labelOf(last.status).toLowerCase()} ${formatDuration(ctx.now - (last.finishedAt ?? last.updatedAt ?? ctx.now))} ago` : "no takes yet", "nothing queued"];
    list.text(parts.filter(Boolean).join(" · "), x + 14, y + 50, { size: 11.5, mono: true, color: ["muted", 1], max: w - 28 });
    return;
  }
  list.run([{ s: git?.branch ?? "no worktree yet", size: 11.5, weight: 400, mono: true, color: ["fg", 1] }, { s: gitLine(git, null), size: 11.5, weight: 400, mono: true, color: ["muted", 1] }], x + 14, y + 48, { max: w - 28 });
  if (pr) list.text(`PR #${pr.number} · ${pr.state}${pr.checks === "none" ? "" : ` · checks ${pr.checks}`}`, x + 14, y + 66, { size: 11.5, mono: true, color: ["muted", 1], max: w - 28 });
  const boxY = y + 78;
  const next = context.queued[0];
  const nextW = next || context.queuedCount ? Math.min(210, (w - 38) / 2) : 0;
  const taskW = w - 28 - (nextW ? nextW + 10 : 0);
  if (context.current) {
    const issueId = ctx.issues?.taskIssue(context.current) ?? null;
    const issue = issueId ? ctx.issues.issueFor(member) : null;
    card(list, [x + 14, boxY, taskW, 50], { fill: null });
    list.text(issueId ?? termsFor("movies").current, x + 24, boxY + 18, { size: 11.5, mono: true, color: ["fg", 1], max: taskW * 0.5 });
    if (issue?.id === issueId && issue.state) list.text(issue.state, x + 14 + taskW - 10, boxY + 18, { size: 11.5, color: [issue.tone, 1], align: "right", max: taskW * 0.45 });
    list.text(issue?.id === issueId && issue.title ? issue.title : context.current.summary, x + 24, boxY + 38, { size: 12.5, color: ["strong", 1], max: taskW - 20 });
  }
  if (nextW) {
    const nx = x + w - 14 - nextW;
    card(list, [nx, boxY, nextW, 50], { fill: null, stroke: ["yellow", 1], dash: [4, 3] });
    list.text(`Next up · ${Math.max(context.queuedCount, context.queued.length)} queued`, nx + 10, boxY + 18, { size: 11.5, mono: true, color: ["yellow", 1], max: nextW - 20 });
    if (next) list.text(next.summary, nx + 10, boxY + 38, { size: 12.5, color: ["fg", 1], max: nextW - 20 });
  }
}

/** The stand-ins as chips, wrapping. Returns the bottom. */
function standIns(list, ctx, x, y, w, subagents) {
  const label = `${termsFor("movies").subagents} · ${subagents.length}`;
  eyebrow(list, label, x, y + 4);
  let cx = x + monoWidth(label, 10) + 14;
  let cy = y;
  if (!subagents.length) list.text("none", cx, y + 4, { size: 11.5, mono: true, color: ["muted", 1] });
  subagents.forEach((sub, i) => {
    const text = subagentText(sub, ctx.now);
    const cw = Math.min(w, monoWidth(text, 11.5) + 24);
    if (cx + cw > x + w && cx > x) {
      cx = x;
      cy += 30;
    }
    list.rrect(cx, cy - 10, cw, 24, 12, { stroke: ["accent", 1] });
    list.text(text, cx + 12, cy + 6, { size: 11.5, mono: true, color: ["accent", 1], max: cw - 24 });
    list.hit({ id: `sub:${i}`, kind: "sub", name: sub.title, rect: [cx, cy - 10, cw, 24] });
    cx += cw + 8;
  });
  return cy + 18;
}

/** The take log: the last eight takes on a strip, newest first. Returns the bottom. */
function takeLog(list, ctx, x, y, w, member) {
  const terms = termsFor("movies");
  eyebrow(list, terms.log, x, y, { color: ["fg", 1] });
  list.text("Last 8 takes, newest first.", x + 14 + monoWidth(terms.log, 10), y, { size: 12.5, color: ["muted", 1], max: w - 100 });
  const takes = outcomesOf(member).slice(0, 8);
  if (!takes.length) {
    list.text("No takes yet.", x, y + 26, { size: 12.5, color: ["muted", 1] });
    return y + 34;
  }
  const { rects, bottom } = filmStrip(list, x, y + 12, w, takes.length, LOG_H, 120, 8);
  takes.forEach(({ task, project }, i) => {
    const [fx, fy, fw, fh] = rects[i];
    frame(list, rects[i], task.status === "completed" ? "idle" : task.status);
    list.hit({ id: `log:${task.id}`, kind: "recent", ref: task, rect: rects[i] });
    eyebrow(list, project ?? "Default project", fx + 8, fy + 18, { max: fw - 16 });
    list.text(labelOf(task.status), fx + 8, fy + 34, { size: 11, mono: true, color: [toneOf(task.status), 1], max: fw - 16 });
    list.text(task.summary, fx + 8, fy + 51, { size: 11.5, color: ["fg", 1], max: fw - 16, lines: 2, lh: 15 });
    list.text(tookAgo(task, ctx.now), fx + 8, fy + fh - 9, { size: 10.5, mono: true, color: ["muted", 1], max: fw - 16 });
  });
  return bottom;
}

/** Facts on the runner's slate. */
function runnerFacts(ctx, ship, member, view) {
  const takes = (member.contexts ?? []).reduce((sum, context) => sum + context.recentCount, 0);
  return [
    [wordsFor("movies").ship, ship.name, { mono: false }],
    [termsFor("movies").scene, ctx.issues?.issueFor(member)?.id ?? "—"],
    [termsFor("movies").takes, String(takes)],
    ["Model", view.model ?? "—"],
    ["Backend", view.backend ?? "—"],
    ["Projects", String(view.contexts.length)],
  ];
}

/** The crew tier. */
export function runnerTier(list, ctx, ship, member, clap) {
  const view = crewView(member);
  const box = contentBox(ctx.W);
  const side = box.w >= 900;
  const slateW = side ? box.w - SIDE_W - GAP : box.w;
  let y = slate(list, box.x, box.y, slateW, { label: wordsFor("movies").runner, title: view.name, titleSize: 22, entries: runnerFacts(ctx, ship, member, view), clap, minH: side ? 130 : 0 });
  const panel = side ? [box.x + slateW + GAP, box.y, SIDE_W, y - box.y] : [box.x, y + GAP, box.w, 130];
  nowPanel(list, ctx, panel, view);
  if (!side) y = panel[1] + panel[3];
  const wide = box.w >= 720;
  const reelSize = Math.min(REEL_W, box.w - 40);
  const reelTop = y + GAP + 30;
  const reelX = wide ? box.x + REEL_W / 2 : box.x + box.w / 2;
  reel(list, ctx, reelX, reelTop + reelSize / 2 + 10, reelSize, member, view);
  const caption = `${termsFor("movies").reel}: every take in the last 24 hours, newest at the top`;
  const captionY = reelTop + reelSize + 60;
  list.text(caption, reelX, captionY, { size: 12, color: ["muted", 1], align: "center", max: wide ? REEL_W : box.w, lines: 2, lh: 16 });
  const colX = wide ? box.x + REEL_W + 24 : box.x;
  const colW = wide ? box.w - REEL_W - 24 : box.w;
  let cy = wide ? y + GAP : captionY + 36;
  for (const context of view.contexts) {
    const h = projectHeight(context);
    projectCard(list, ctx, [colX, cy, colW, h], context, member);
    cy += h + 12;
  }
  cy = standIns(list, ctx, colX, cy + 12, colW, view.subagents);
  const top = Math.max(cy, wide ? captionY + 16 : 0) + GAP + 12;
  const bottom = takeLog(list, ctx, box.x, top, box.w, member);
  list.extent = bottom + footRoom(ctx);
}
