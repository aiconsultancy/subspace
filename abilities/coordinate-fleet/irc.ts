import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { Effect, Option } from "effect";
import type { Proposal, Result } from "./contract.ts";
import { home, reserve } from "./reservations.ts";

// Invoke the hosted helper with validated names, a fleet ID and fixed handover wording.
const helper = (script: string, args: string[]) =>
  Effect.tryPromise(
    async (signal) =>
      (
        await promisify(execFile)("node", [join(home(), "bin", script), ...args], {
          signal,
          timeout: 30000,
          maxBuffer: 256 * 1024,
        })
      ).stdout,
  );
const irc = (...args: string[]) => helper("subspace_irc.mjs", ["--sign-in", "pairing", ...args]);

const identity = (origin: string, actor: string, channel: string) =>
  Effect.gen(function* () {
    const raw = yield* helper("subspace_token.mjs", ["--describe"]);
    const authorised = yield* Effect.try(() => {
      const settings = JSON.parse(raw);
      return (
        settings.sign_in === "pairing" &&
        settings.hosted === true &&
        new URL(settings.api_url).origin === origin
      );
    });
    if (!authorised) return null;
    const [header, ...lines] = (yield* irc("channels")).split("\n");
    const prefix = "You are " + actor + ", IRC account ";
    if (
      !header.startsWith(prefix) ||
      !header.endsWith(".") ||
      !lines.some((line) => line.trim().split(/\s+/u)[0] === channel)
    )
      return null;
    const nick = header.slice(prefix.length, -1);
    return /^[^\s<>]+$/u.test(nick) ? nick : null;
  });

// Match show() in subspace_irc.mjs. Never treat a quote from another officer as a receipt.
export function delivered(history: string, nick: string, message: string) {
  return history.split("\n").some((line) => {
    const clean = line
      .replace(/^\d{4}-\d\d-\d\d \d\d:\d\d /u, "")
      .replace(/  \[id [^\s,\]]+\]$/u, "");
    return clean === "<" + nick + "> " + message || clean === "<" + nick + "-agent> " + message;
  });
}

export function notify(
  proposal: Proposal,
  origin: string,
  stillEligible: Effect.Effect<boolean>,
): Effect.Effect<Result["notification"]> {
  return Effect.gen(function* () {
    const { fleet, channel, message, agent, actor, issueId, assigneeId } = proposal;
    if (!channel || !message) return "refused" as const;
    const nick = yield* identity(origin, actor, channel);
    if (!nick) return "refused" as const;
    const route = ["--fleet", fleet];
    const observed = irc("history", channel, ...route, "--limit", "100").pipe(
      Effect.map((lines) => delivered(lines, nick, message)),
    );
    if (yield* observed) return "observed" as const;
    if (!(yield* stillEligible)) return "refused" as const;
    const version = proposal.version + Number(proposal.actions === "both");
    const record = yield* reserve("send", [origin, issueId, version, fleet, assigneeId, channel]);
    if (Option.isNone(record)) return "uncertain" as const;
    const body = message.slice(("[on behalf of " + actor + " (" + agent + ")] ").length);
    const sent = yield* Effect.option(
      irc("say", channel, ...route, "--as", agent, "--for", actor, "--", body),
    );
    if (Option.isSome(sent)) return "done" as const;
    return (yield* observed.pipe(Effect.orElseSucceed(() => false)))
      ? ("observed" as const)
      : ("uncertain" as const);
  }).pipe(Effect.orElseSucceed(() => "refused" as const));
}
