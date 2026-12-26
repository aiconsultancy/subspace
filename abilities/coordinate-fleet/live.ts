import { Effect, Option, Schema } from "effect";
import { accountFor, apiPath } from "../_subspace/client.ts";
import { Initiative, PlanInitiative } from "../plan-initiative/contract.ts";
import { Channel, PrepareFleetBriefing } from "../prepare-fleet-briefing/contract.ts";
import { CoordinateFleet, type Proposal, type Result, type Request } from "./contract.ts";
import { Directory, Issue, Project, ready, select } from "./eligibility.ts";
import { handover } from "./irc.ts";
import { digestOf, reserve } from "./reservations.ts";

const Routes = Schema.Struct({
  items: Schema.Array(Schema.Struct({ fleet: Schema.NullOr(Directory) })),
});
const statuses = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({ shipId: Schema.NullOr(Schema.String), freshness: Channel.fields.freshness }),
  ),
});
type Account = ReturnType<typeof accountFor>;
type Captain = (typeof Directory.Type)["agents"][number];
const routed = Effect.fnUntraced(function* (
  get: Account["get"],
  directory: typeof Directory.Type,
  captain: Captain,
) {
  const { tls, host, port } = directory.irc;
  if (!tls || !host || !port) return false;
  const routes = yield* Effect.option(get("/me/initiatives", Routes));
  return (
    Option.isSome(routes) &&
    routes.value.items.some(
      ({ fleet }) =>
        fleet?.id === directory.id &&
        digestOf([fleet.irc, fleet.agents.find((a) => a.userId === captain.userId)]) ===
          digestOf([directory.irc, captain]),
    )
  );
});

function exclusion(
  row: typeof Issue.Type,
  project: typeof Project.Type,
  initiative: string,
  assign: boolean,
) {
  if (project.archived || project.id !== row.projectId || project.initiativeId !== initiative)
    return "Project inactive or outside the initiative.";
  if (!project.access?.canEditWork) return "Project edit access required.";
  if (assign && row.assignee) return "Issue already assigned.";
  if (assign && !row.readyForAgents) return "Mark the issue ready for agents first.";
  if (!assign && !row.assignee) return "Notify requires an existing assignee.";
  if (!ready(row, row.assignee?.userId ?? null))
    return "Issue closed, archived, blocked or a tracker.";
  return null;
}

type Scope = {
  account: Account;
  origin: string;
  userId: string;
  proposal: Proposal;
  body: string;
  initiative: typeof Initiative.Type;
  project: typeof Project.Type;
  captain: Captain;
  server: (typeof Directory.Type)["irc"];
};

// Recheck the selected captain only. Fleet-wide reporting pages and unrelated
// roster edits do not determine their ability to accept this handover.
function eligible(
  { account, origin, userId, proposal: p, initiative, project, captain, server }: Scope,
  assign: boolean,
) {
  return Effect.gen(function* () {
    const { get } = account;
    const path = "/fleets/" + encodeURIComponent(p.fleet);
    const directory = yield* get(path, Directory);
    if (directory.id !== p.fleet) return false;
    const channels = yield* get(path + "/channel-statuses", statuses);
    const notify = p.actions !== "assign";
    const { agent } = yield* select(get, {
      directory,
      channels: channels.items,
      issue: p.issue,
      pinned: p.assigneeId,
      notify,
    });
    if (!agent || digestOf([agent]) !== digestOf([captain])) return false;
    if (
      notify &&
      (digestOf([directory.irc]) !== digestOf([server]) || !(yield* routed(get, directory, agent)))
    )
      return false;
    const scope = yield* get("/initiatives/" + p.initiative, Initiative);
    const access = yield* get("/projects/" + encodeURIComponent(project.id), Project);
    if (
      digestOf([scope, access]) !== digestOf([initiative, project]) ||
      (yield* account.connect).base.origin !== origin ||
      (yield* account.me).userId !== userId
    )
      return false;
    const current = yield* get("/issues/" + p.issue, Issue);
    if (
      current.id !== p.issueId ||
      current.identifier !== p.issue ||
      current.projectId !== project.id ||
      current.version !== (assign ? p.version : p.handoverVersion)
    )
      return false;
    return (
      !exclusion(current, access, p.initiative, assign) &&
      (assign || current.assignee?.userId === p.assigneeId)
    );
  }).pipe(Effect.orElseSucceed(() => false));
}

const assignIssue = Effect.fnUntraced(function* (scope: Scope) {
  const { account, proposal: p, origin } = scope;
  const lock = yield* reserve("assignment", [origin, p.assigneeId]);
  if (Option.isNone(lock)) return "refused" as const;
  const release = lock.value;
  if (!(yield* eligible(scope, true))) {
    yield* release;
    return "refused" as const;
  }
  const path = "/issues/" + p.issue;
  const saved = yield* Effect.result(
    account.send("PATCH", path, { version: p.version, assigneeId: p.assigneeId }, Issue, {
      origin,
      actor: scope.userId,
    }),
  );
  if (
    saved._tag === "Failure" &&
    (saved.failure._tag === "SubspaceRefused" || saved.failure._tag === "SubspaceNotConnected")
  ) {
    yield* release;
    return "refused" as const;
  }
  const persisted = yield* Effect.option(account.get(path, Issue));
  if (
    Option.isNone(persisted) ||
    persisted.value.id !== p.issueId ||
    persisted.value.version !== p.handoverVersion ||
    !ready(persisted.value, p.assigneeId)
  )
    return "uncertain" as const;
  yield* release;
  return saved._tag === "Success" ? ("done" as const) : ("observed" as const);
});

const execute = Effect.fnUntraced(function* (scope: Scope, result: Result) {
  const { proposal: p } = scope;
  const delivery = handover(scope);
  if (p.actions === "both" && !(yield* delivery.preflight))
    return {
      ...result,
      notification: "refused" as const,
      reasons: [
        ...result.reasons,
        "Verify the hosted helper, IRC identity, channel and previous deliveries before assignment.",
      ],
    };
  const assignment = p.actions === "notify" ? ("none" as const) : yield* assignIssue(scope);
  if (assignment === "refused")
    return {
      ...result,
      assignment,
      reasons: [
        ...result.reasons,
        "Captain reserved, eligibility changed or assignment refused. Refresh the plan.",
      ],
    };
  if (assignment === "uncertain" || assignment === "observed")
    return {
      ...result,
      assignment,
      reasons: [...result.reasons, "Inspect the issue before retrying. No notification sent."],
    };
  if (p.actions === "assign") return { ...result, assignment };
  const notification = yield* delivery.notify(eligible(scope, false));
  const reasons =
    notification === "done"
      ? result.reasons
      : [
          ...result.reasons,
          "Inspect the ship channel before further action. Never resend blindly.",
        ];
  return { ...result, assignment, notification, reasons };
});

const decide = Effect.fnUntraced(function* (
  scope: Scope,
  result: Result,
  approval: Request["approval"],
) {
  const { actions } = scope.proposal;
  if (!approval)
    return {
      ...result,
      assignment: actions === "notify" ? ("none" as const) : ("proposed" as const),
      notification: actions === "assign" ? ("none" as const) : ("proposed" as const),
    };
  if (approval.actions !== actions || approval.digest !== result.digest)
    return {
      ...result,
      preview: null,
      digest: null,
      reasons: [...result.reasons, "Plan changed. Request a fresh preview and approval."],
    };
  return yield* execute(scope, result);
});

export const CoordinateFleetLive = CoordinateFleet.live(
  Effect.gen(function* () {
    const plan = yield* PlanInitiative;
    const briefing = yield* PrepareFleetBriefing;
    return Effect.fn(function* (
      { initiative, issue, fleet, agent, actions = "assign", approval },
      { secrets },
    ) {
      const account = accountFor(secrets.SUBSPACE_TOKEN);
      return yield* account.withSession(({ origin, actor }) => Effect.gen(function* () {
        const { get } = account;
        const me = yield* account.me;
        const assign = actions !== "notify",
          notify = actions !== "assign";
        const sources = [apiPath("/me")];
        const result: Result = {
          observedAt: new Date().toISOString(),
          reasons: [],
          sources,
          preview: null,
          digest: null,
          assignment: "none",
          notification: "none",
        };
        const stop = (reason: string, reasons: string[] = []) => ({
          ...result,
          sources: [...new Set(sources)],
          reasons: [...reasons, reason],
        });
        if (me.userId !== actor || me.kind !== "human") return stop("Use a human account for manual coordination.");
        if (notify && Option.isSome(yield* Effect.option(secrets.SUBSPACE_TOKEN)))
          return stop("Use the paired account without a token override for IRC.");
        const work = yield* plan({ initiative, issues: [issue] });
        sources.push(...work.sources);
        const candidate = work.candidates.find((c) => c.identifier === issue);
        if (!candidate || work.gaps.length || work.initiative.status !== "active")
          return stop("Require an active initiative and complete plan. " + work.gaps.join("; "));
        const report = yield* briefing({ fleet, currentOnly: true });
        sources.push(...report.sources);
        const id = report.fleet.id;
        if (!work.initiative.effectiveFleetIds?.includes(id))
          return stop("Fleet outside the initiative.");
        const path = "/issues/" + issue,
          directoryPath = "/fleets/" + encodeURIComponent(id);
        const row = yield* get(path, Issue);
        if (row.identifier !== issue || row.version !== candidate.version)
          return stop("Issue changed since planning.");
        const projectPath = "/projects/" + encodeURIComponent(row.projectId);
        const project = yield* get(projectPath, Project);
        sources.push(...[path, projectPath, directoryPath].map((path) => apiPath(path)));
        const reason = exclusion(row, project, work.initiative.id, assign);
        if (reason) return stop(reason);
        const directory = yield* get(directoryPath, Directory);
        if (directory.id !== id) return stop("Fleet changed.");
        const selected = yield* select(get, {
          directory,
          channels: report.channels,
          issue,
          pinned: row.assignee?.userId ?? null,
          notify,
        });
        sources.push(...selected.sources);
        const { agent: captain, reasons } = selected;
        if (!captain?.shipId) return stop("No eligible captain.", reasons);
        if (notify) {
          sources.push(apiPath("/me/initiatives"));
          if (!(yield* routed(get, directory, captain)))
            return stop("No matching authorised TLS fleet route.", reasons);
        }
        const handoverVersion = assign ? row.version + 1 : row.version;
        const body = notify
          ? `${captain.ircNick}, please pick up ${issue} (v${handoverVersion}) and report any blockers.`
          : "";
        const message = notify ? `[on behalf of ${me.displayName} (${agent})] ${body}` : null;
        if (
          message &&
          (/\p{Cc}/u.test(message) ||
            Buffer.byteLength(message) > 270 ||
            me.displayName.trim() !== me.displayName ||
            me.displayName.length > 60)
        )
          return stop("Invalid or oversized attribution.", reasons);
        const preview: Proposal = {
          issue,
          issueId: row.id,
          version: row.version,
          handoverVersion,
          initiative: work.initiative.id,
          fleet: id,
          captain: captain.name,
          assigneeId: captain.userId,
          shipId: captain.shipId,
          channel: captain.shipChannel,
          actor: me.displayName,
          agent,
          actions,
          message,
        };
        const digest = digestOf([
          origin,
          me.userId,
          preview,
          work.initiative,
          candidate,
          project,
          captain,
          notify ? directory.irc : null,
        ]);
        const proposed = { ...result, preview, digest, reasons, sources: [...new Set(sources)] };
        const scope: Scope = {
          account,
          origin,
          userId: me.userId,
          proposal: preview,
          body,
          initiative: work.initiative,
          project,
          captain,
          server: directory.irc,
        };
        return yield* decide(scope, proposed, approval);
      }));
    });
  }),
);
