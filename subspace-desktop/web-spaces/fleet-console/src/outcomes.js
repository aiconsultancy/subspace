// Finished work over time, for the Movies and Business boards: Dailies,
// Delivery, the worklog, standup columns and the "today" counts. Everything
// comes from the crew contexts the Fleet API sends: each context keeps its
// eight newest outcomes (`recent`) and counts all of them (`recentCount`), so
// a count over a window says when older outcomes may be missing. Pure.

import { taskEnd } from "./model.js";
import { universeOf } from "./universe.js";

export const HOUR_MS = 3600e3;
export const HALF_DAY_MS = 12 * HOUR_MS;
export const DAY_MS = 24 * HOUR_MS;

/** Outcome statuses that count as failed or unconfirmed: a person should look. */
export const NEEDS_LOOK = new Set(["uncertain", "abandoned"]);

const outcomeCache = new WeakMap();

/**
 * Every outcome a member's contexts retain, newest first, each once, with
 * the project it belongs to. Members are immutable, so this is memoized.
 */
export function outcomesOf(member) {
  let list = outcomeCache.get(member);
  if (!list) {
    const seen = new Set();
    list = [];
    for (const context of member.contexts ?? []) {
      for (const task of context.recent ?? []) {
        if (seen.has(task.id)) continue;
        seen.add(task.id);
        list.push({ task, project: context.project });
      }
    }
    list.sort((a, b) => taskEnd(b.task) - taskEnd(a.task));
    outcomeCache.set(member, list);
  }
  return list;
}

/** Outcomes that ended in [from, to], newest first. */
export const outcomesBetween = (member, from, to) => outcomesOf(member).filter(({ task }) => taskEnd(task) >= from && taskEnd(task) <= to);

/**
 * Whether retention may hide outcomes that ended since `from`: a context's
 * retained eight all fall in the window and it counts others.
 */
export function moreSince(members, from) {
  return members.some((member) =>
    (member.contexts ?? []).some((context) => {
      const oldest = context.recent.at(-1);
      return context.recentCount > context.recent.length && Boolean(oldest) && taskEnd(oldest) >= from;
    }),
  );
}

/**
 * How many outcomes ended since `from`, across `members`; only those with
 * `status` when it is given. `more` is true when retention may hide some
 * (`moreSince`), so the real number may be higher.
 */
export function countSince(members, from, to, status = null) {
  let count = 0;
  for (const member of members) {
    const outcomes = outcomesBetween(member, from, to);
    count += status === null ? outcomes.length : outcomes.filter(({ task }) => task.status === status).length;
  }
  return { count, more: moreSince(members, from) };
}

/**
 * What a universe's "done" counters count since `from`: every outcome in
 * Movies (a take is a take, failed or not) and completed work only in
 * Business. Space has no such counter and counts every outcome.
 */
export const doneSince = (universe, members, from, to) => countSince(members, from, to, universeOf(universe).board?.done ?? null);

/** A count as shown: "8", or "8+" when older outcomes may be missing. */
export const countText = ({ count, more }) => `${count}${more ? "+" : ""}`;

/** Local midnight before `now`: where "today" starts. */
export function startOfDay(now) {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/** When a task began, for drawing it as a span: its start, else its creation, else its end. */
export const taskStart = (task) => task.startedAt ?? task.createdAt ?? taskEnd(task);

/** Tasks in flight across a member's contexts, as {task, project, live}. */
export function currentTasks(member) {
  return (member.contexts ?? []).filter((context) => context.current).map((context) => ({ task: context.current, project: context.project, live: true }));
}

/**
 * Spans on a timeline from `from` to `now` for outcomes and tasks in flight
 * (`live`, which run until now), clipped to the window.
 */
export function spans(entries, from, now) {
  const result = [];
  for (const { task, project, live } of entries) {
    const end = live ? now : taskEnd(task);
    const start = Math.min(taskStart(task), end);
    if (end < from || start > now) continue;
    result.push({ task, project, live: Boolean(live), t0: Math.max(from, start), t1: Math.min(now, end) });
  }
  return result;
}

/** Spans from `from` to `now` of every outcome and task in flight across `members`. */
export const memberSpans = (members, from, now) => spans(members.flatMap((member) => [...outcomesBetween(member, from, now), ...currentTasks(member)]), from, now);

/**
 * Outcomes per hour for the last `hours` hours, oldest first. Bucket i covers
 * [now - (hours - i) h, now - (hours - i - 1) h). Each bucket counts completed
 * tasks and flags abandoned and uncertain ones. `more` is true when retention
 * may hide outcomes in the window (`moreSince`), so totals are lower bounds.
 */
export function hourly(members, now, hours = 12) {
  const from = now - hours * HOUR_MS;
  const buckets = Array.from({ length: hours }, () => ({ done: 0, abandoned: 0, uncertain: 0 }));
  for (const member of members) {
    for (const { task } of outcomesBetween(member, from, now)) {
      const bucket = buckets[Math.min(hours - 1, Math.floor((taskEnd(task) - from) / HOUR_MS))];
      if (task.status === "completed") bucket.done += 1;
      else if (task.status === "abandoned") bucket.abandoned += 1;
      else if (task.status === "uncertain") bucket.uncertain += 1;
    }
  }
  return { buckets, more: moreSince(members, from) };
}

/**
 * A team's standup over the last `window` ms: done (completed outcomes),
 * doing (tasks in flight), next (queued tasks, and how many the queues hold)
 * and look (uncertain tasks in flight and failed or unconfirmed outcomes).
 * Each entry is {task, member}; lists are newest first, the queue in order.
 * `more` is true when retention may hide outcomes in the window, so done
 * and look may hold more than they list.
 */
export function standup(members, now, window = HALF_DAY_MS) {
  const from = now - window;
  const done = [];
  const doing = [];
  const next = [];
  const look = [];
  let queued = 0;
  for (const member of members) {
    for (const { task } of outcomesBetween(member, from, now)) {
      if (task.status === "completed") done.push({ task, member });
      else if (NEEDS_LOOK.has(task.status)) look.push({ task, member });
    }
    for (const context of member.contexts ?? []) {
      queued += Math.max(context.queuedCount, context.queued.length);
      for (const task of context.queued) next.push({ task, member });
      if (!context.current) continue;
      (context.current.status === "uncertain" ? look : doing).push({ task: context.current, member });
    }
  }
  const newest = (a, b) => taskEnd(b.task) - taskEnd(a.task);
  return { done: done.sort(newest), doing: doing.sort(newest), next, look: look.sort(newest), queued, more: moreSince(members, from) };
}
