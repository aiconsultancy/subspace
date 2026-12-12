// Ties issue references to a source of answers: the bridge's issues contract
// in live mode, the sample answers in sample mode, or nothing when the
// permission or a board is missing (then every query quietly returns empty).

import { createIssueResolver, extractIdentifiers, issueStateOf } from "./issues.js";
import { issueSources, workSources } from "./model.js";
import { SAMPLE_SCOPE, sampleResolve } from "./sample.js";

/** `compute(key)` worked out once per key object, until `clear()`. */
function memo(compute) {
  let values = new WeakMap();
  const get = (key) => {
    if (!values.has(key)) values.set(key, compute(key));
    return values.get(key);
  };
  get.clear = () => {
    values = new WeakMap();
  };
  return get;
}

/** `getBridge()` returns the connected bridge (it is set up after this binding). */
export function createIssueBinding({ getBridge, onChange }) {
  let enabled = false;
  let scope = null;
  let resolver = null;
  let canOpen = false;
  /** Identifiers `sources` name, at most `limit`; the resolver is asked about them. */
  const wanted = (sources, limit = Infinity) => {
    const ids = extractIdentifiers(sources, scope).slice(0, limit);
    if (ids.length) resolver.want(ids);
    return ids;
  };
  // Per member: every identifier, and the one of the work in flight. Per task: the first its summary names.
  const linkedIds = memo((member) => wanted(issueSources(member)));
  const workId = memo((member) => wanted(workSources(member), 1)[0] ?? null);
  const taskId = memo((task) => extractIdentifiers([{ kind: "text", text: task.summary }], scope)[0] ?? null);

  return {
    get enabled() {
      return enabled;
    },
    get canOpen() {
      return canOpen;
    },
    get scope() {
      return scope;
    },
    /** Choose the answer source for `sample` or live mode. */
    async setup(sample) {
      resolver?.clear();
      for (const cache of [linkedIds, workId, taskId]) cache.clear();
      enabled = false;
      resolver = null;
      scope = null;
      if (sample) {
        scope = SAMPLE_SCOPE;
        resolver = createIssueResolver({ resolve: async (ids) => sampleResolve(ids), onChange });
        canOpen = true;
        enabled = true;
        return onChange();
      }
      const bridge = getBridge();
      if (bridge?.issues.available()) {
        const answer = await bridge.issues.scope();
        if (answer && Array.isArray(answer.teamKeys) && answer.teamKeys.length) {
          scope = answer;
          resolver = createIssueResolver({ resolve: (ids) => bridge.issues.resolve(ids), onChange });
          canOpen = bridge.issues.canOpen();
          enabled = true;
        }
      }
      onChange();
    },
    /** A crew member's identifiers, in order; asks the resolver for new ones. Cached per member object. */
    idsFor(member) {
      return enabled && member ? linkedIds(member) : [];
    },
    get(id) {
      return resolver?.get(id) ?? null;
    },
    /**
     * An issue by identifier: its identifier and tone, with its title and
     * state once the board answers; null when the board has no such issue.
     */
    describe(id) {
      if (!enabled || !id) return null;
      const answer = resolver.get(id);
      if (answer && answer.state !== "available" && answer.state !== "pending") return null;
      const summary = answer?.state === "available" ? answer.summary : null;
      return { id, title: summary?.title ?? null, state: summary?.state?.name ?? null, tone: summary ? issueStateOf(summary.state?.kind).tone : "muted" };
    },
    /** A member's first linked issue, as `describe` tells it. */
    issueFor(member) {
      return this.describe(this.idsFor(member)[0]);
    },
    /**
     * The issue a member is working on, as `describe` tells it: the first one
     * their task in flight and its own project context name (`workSources`),
     * never one queued in another project. Cached per member object.
     */
    workIssue(member) {
      return enabled && member ? this.describe(workId(member)) : null;
    },
    /** The canvas badge for a member: its first linked issue, toned by state. */
    badgeFor(member) {
      const issue = this.issueFor(member);
      return issue && { identifier: issue.id, tone: issue.tone };
    },
    /** The first identifier a task's summary names, or null. Cached per task object. */
    taskIssue(task) {
      return enabled && task ? taskId(task) : null;
    },
    refresh() {
      resolver?.refresh();
    },
    /**
     * What the scene may ask about issues, and nothing else: a member's badge
     * by ship and member id (found with `memberAt`), the issue they are
     * working on, the issue a task names and an issue by identifier.
     */
    forScene(memberAt) {
      return Object.freeze({
        badge: (shipId, memberId) => this.badgeFor(memberAt(shipId, memberId)),
        workIssue: (member) => this.workIssue(member),
        taskIssue: (task) => this.taskIssue(task),
        describe: (id) => this.describe(id),
      });
    },
  };
}
