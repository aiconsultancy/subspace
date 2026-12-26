import { Effect, Option, Schema } from "effect";
import { accountFor, apiPath } from "../_subspace/client.ts";
import { Initiative, PlanInitiative } from "../plan-initiative/contract.ts";
import { Channel, PrepareFleetBriefing } from "../prepare-fleet-briefing/contract.ts";
import { CoordinateFleet, type Proposal, type Result } from "./contract.ts";
import { Directory, Issue, Project, ready, select } from "./eligibility.ts";
import { digestOf, irc } from "./irc.ts";

const Routes = Schema.Struct({
  items: Schema.Array(Schema.Struct({ fleet: Schema.NullOr(Directory) })),
});
const statuses = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({ shipId: Schema.NullOr(Schema.String), freshness: Channel.fields.freshness }),
  ),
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
      const { get } = account;
      const me = yield* account.me;
      const origin = (yield* account.connect).base.origin;
      const assign = actions !== "notify",
        notify = actions !== "assign";
      const reasons: string[] = [],
        sources = [apiPath("/me")];
      const result: Result = {
        observedAt: new Date().toISOString(),
        reasons,
        sources,
        preview: null,
        digest: null,
        assignment: "none",
        notification: "none",
      };
      const stop = (reason: string) => ({ ...result, reasons: [...reasons, reason] });
      if (me.kind !== "human") return stop("Use a human account for manual coordination.");
      if (notify && Option.isSome(yield* Effect.option(secrets.SUBSPACE_TOKEN)))
        return stop("Use the paired account without a token override for IRC.");
      const work = yield* plan({ initiative, issues: [issue] });
      sources.push(...work.sources);
      const candidate = work.candidates.find((c) => c.identifier === issue);
      if (!candidate || work.gaps.length || work.initiative.status !== "active")
        return stop("Require an active initiative and complete plan. " + work.gaps.join("; "));
      const report = yield* briefing({ fleet });
      sources.push(...report.sources);
      const id = report.fleet.id;
      if (report.gaps.length || !work.initiative.effectiveFleetIds?.includes(id))
        return stop("Fleet briefing incomplete or fleet outside the initiative.");
      const path = "/issues/" + issue,
        directoryPath = "/fleets/" + encodeURIComponent(id);
      const row = yield* get(path, Issue);
      const projectPath = "/projects/" + encodeURIComponent(row.projectId);
      const project = yield* get(projectPath, Project);
      sources.push(...[path, projectPath, directoryPath].map((path) => apiPath(path)));
      const assigned = assign ? null : (row.assignee?.userId ?? null);
      if (
        project.archived ||
        project.id !== row.projectId ||
        project.initiativeId !== work.initiative.id ||
        !project.access?.canEditWork ||
        row.identifier !== issue ||
        row.version !== candidate.version ||
        (!assign && !assigned) ||
        !ready(row, assigned)
      )
        return stop(
          "Require editable in-scope, unblocked work, ready and unassigned for assignment or already assigned for notification.",
        );
      const directory = yield* get(directoryPath, Directory);
      if (directory.id !== id) return stop("Fleet changed.");
      if (notify) {
        const routes = yield* get("/me/initiatives", Routes);
        sources.push(apiPath("/me/initiatives"));
        if (
          !directory.irc.tls ||
          !directory.irc.host ||
          !directory.irc.port ||
          !routes.items.some(
            ({ fleet }) => fleet?.id === id && digestOf(fleet) === digestOf(directory),
          )
        )
          return stop("No matching authorised TLS fleet route.");
      }
      const captain = yield* select(
        get,
        directory,
        report.channels,
        issue,
        assigned,
        notify,
        reasons,
        sources,
      );
      if (!captain?.shipId) return stop("No eligible captain.");
      const message = notify
        ? `[on behalf of ${me.displayName} (${agent})] ${captain.ircNick}, please pick up ${issue} and report any blockers.`
        : null;
      if (
        message &&
        (/\p{Cc}/u.test(message) ||
          Buffer.byteLength(message) > 270 ||
          me.displayName.trim() !== me.displayName ||
          me.displayName.length > 60)
      )
        return stop("Invalid or oversized attribution.");
      const preview: Proposal = {
        issue,
        issueId: row.id,
        version: row.version,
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
        directory,
      ]);
      const proposed: Result = {
        ...result,
        preview,
        digest,
        assignment: assign ? "proposed" : "none",
        notification: notify ? "proposed" : "none",
      };
      if (!approval) return proposed;
      if (approval.actions !== actions || approval.digest !== digest)
        return stop("Plan changed. Request a fresh preview and approval.");
      const sameAccount = Effect.gen(function* () {
        return (
          (yield* account.connect).base.origin === origin &&
          (yield* account.me).userId === me.userId
        );
      });
      const sameScope = Effect.gen(function* () {
        const scope = yield* get("/initiatives/" + initiative, Initiative);
        return (
          digestOf(scope) === digestOf(work.initiative) &&
          digestOf(yield* get(projectPath, Project)) === digestOf(project) &&
          digestOf(yield* get(directoryPath, Directory)) === digestOf(directory) &&
          (yield* sameAccount)
        );
      });
      if (!(yield* sameScope)) return stop("Account, permissions, initiative or roster changed.");
      const execution = { ...result, preview, digest };
      if (assign) {
        const saved = yield* account
          .send("PATCH", path, { version: row.version, assigneeId: captain.userId }, Issue, origin)
          .pipe(
            Effect.match({
              onSuccess: () => "done" as const,
              onFailure: (e) =>
                e._tag === "SubspaceRefused" ? ("refused" as const) : ("uncertain" as const),
            }),
          );
        if (saved === "refused")
          return {
            ...execution,
            assignment: saved,
            reasons: [...reasons, "Assignment refused. Refresh the issue."],
          };
        const persisted = yield* Effect.option(get(path, Issue));
        const matched =
          Option.isSome(persisted) &&
          persisted.value.id === row.id &&
          persisted.value.version === row.version + 1 &&
          ready(persisted.value, captain.userId);
        if (!matched || saved !== "done")
          return {
            ...execution,
            assignment: matched ? ("observed" as const) : ("uncertain" as const),
            reasons: [...reasons, "Check the issue before retrying. No notification sent."],
          };
      }
      const assignment = assign ? ("done" as const) : ("none" as const);
      if (!notify) return { ...execution, assignment };
      // Joining and reading history can take time. Revalidate *after* that and
      // before reserving the send, including after a successful assignment.
      const stillEligible = Effect.gen(function* () {
        const channels = yield* get(directoryPath + "/channel-statuses", statuses);
        const selected = yield* select(
          get,
          directory,
          channels.items,
          issue,
          captain.userId,
          true,
          reasons,
          sources,
        );
        if (!selected || !(yield* sameScope)) return false;
        const current = yield* get(path, Issue);
        return (
          current.id === row.id &&
          current.version === row.version + Number(assign) &&
          ready(current, captain.userId)
        );
      }).pipe(Effect.orElseSucceed(() => false));
      const outcome = yield* irc()(preview, origin, stillEligible);
      if (outcome !== "done")
        reasons.push("Inspect the ship channel before any further action. Never resend blindly.");
      return { ...execution, assignment, notification: outcome };
    });
  }),
);
