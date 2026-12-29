import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { Effect, Option, Schema } from "effect";
import type { Proposal, Result } from "./contract.ts";
import type { Directory } from "./eligibility.ts";
import { home, reserve } from "./reservations.ts";

type Context = {
  proposal: Proposal;
  origin: string;
  userId: string;
  server: (typeof Directory.Type)["irc"];
  body: string;
  captain: { ircNick: string | null };
};
const receipt = Schema.fromJsonString(Schema.Struct({ observed: Schema.Boolean }));

// Both history and say require the hosted helper to validate the approved route,
// recipient and identity. An older helper rejects --handover before posting.
export function handover({ proposal: p, origin, userId, server, body, captain }: Context) {
  const script = join(home(), "bin", "subspace_irc.mjs");
  const guard = JSON.stringify({ ...p, origin, userId, server, nick: captain.ircNick });
  const call = (action: string, ...args: string[]) =>
    Effect.tryPromise(
      async (signal) =>
        (
          await promisify(execFile)(
            "node",
            [
              script,
              "--sign-in",
              "pairing",
              action,
              p.channel ?? "",
              "--fleet",
              p.fleet,
              "--handover",
              "env",
              ...args,
            ],
            {
              signal,
              timeout: 30000,
              maxBuffer: 256 * 1024,
              env: { ...process.env, SUBSPACE_HANDOVER: guard },
            },
          )
        ).stdout,
    );
  const observed = call("history", "--limit", "100").pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(receipt)),
    Effect.map((r) => r.observed),
  );
  const notify = (stillEligible: Effect.Effect<boolean>): Effect.Effect<Result["notification"]> =>
    Effect.gen(function* () {
      if (yield* observed) return "observed" as const;
      const record = yield* reserve("send", [
        origin,
        p.issueId,
        p.handoverVersion,
        p.fleet,
        p.assigneeId,
        p.channel,
      ]);
      if (Option.isNone(record)) return "uncertain" as const;
      if (!(yield* stillEligible)) {
        yield* record.value;
        return "refused" as const;
      }
      const sent = yield* Effect.result(call("say", "--as", p.agent, "--for", p.actor, "--", body));
      if (sent._tag === "Success") return "done" as const;
      // Status 4 is reserved for the hosted helper's explicit pre-send refusal.
      // Timeouts, process exits and ambiguous writes retain the reservation.
      const cause = sent.failure.cause;
      if (cause instanceof Error && "code" in cause && cause.code === 4) {
        yield* record.value;
        return "refused" as const;
      }
      return (yield* observed.pipe(Effect.orElseSucceed(() => false)))
        ? ("observed" as const)
        : ("uncertain" as const);
    }).pipe(Effect.orElseSucceed(() => "refused" as const));
  return {
    preflight: observed.pipe(
      Effect.map((seen) => !seen),
      Effect.orElseSucceed(() => false),
    ),
    notify,
  };
}
