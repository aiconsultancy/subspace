/**
 * How the requests in a channel stand, from the progress notices agents
 * send. Any member can send such a notice, so one is believed only when it
 * answers a request we hold and the server says it is from the account of an
 * officer that request addresses. The desktop app has the same rule
 * (`thread_status/trust.rs`). A believed notice shows on its request; any
 * other stays an ordinary line.
 */
import { addressees } from "./address.ts";
import { foldName } from "./message.ts";

import type { ChatLine } from "./model.ts";

export type RequestStage =
  | "accepted"
  | "delayed"
  | "done"
  | "reply"
  | "waiting"
  | "working";

export type RequestOutcome = "completed" | "failed" | "noOutput";

interface Phase {
  readonly label: string;
  readonly stage: RequestStage;
  /** The officer is at work, and not queued or waiting. */
  readonly active?: true;
  readonly outcome?: RequestOutcome;
}

const unconfirmed: Phase = { label: "Receipt unconfirmed", stage: "accepted" };
const accepted: Phase = { label: "Accepted", stage: "accepted" };
const queued: Phase = { label: "Queued", stage: "accepted" };
const thinking: Phase = { label: "Thinking", stage: "working", active: true };
const waiting: Phase = { label: "Waiting for an answer", stage: "waiting" };

const writing: Phase = {
  label: "Writing a reply",
  stage: "reply",
  active: true,
};

const phases: ReadonlyMap<string, Phase> = new Map([
  ["received", unconfirmed],
  ["submitting", unconfirmed],
  ["accepted", accepted],
  ["delivered", accepted],
  ["queued", queued],
  ["model", thinking],
  ["reasoning", thinking],
  ["tool", { label: "Using a tool", stage: "working", active: true }],
  ["retry", { label: "Waiting to retry", stage: "working" }],
  ["waiting", waiting],
  ["clarified", { label: "Answer received", stage: "waiting" }],
  ["reply", writing],
  ["completed", { label: "Done", stage: "done", outcome: "completed" }],
  ["failed", { label: "Failed", stage: "done", outcome: "failed" }],
]);

/** What a progress notice says, once it is known to be one. */
interface Marker {
  readonly phase: Phase;
  /** The agent lost its own source of events, so this may be out of date. */
  readonly uncertain: boolean;
}

/** Reads `stage` or `stage,disconnected`; anything else is no marker. */
function readMarker({ progress, result }: ChatLine): Marker | null {
  const [, stage = "", uncertain] =
    /^([^,]+)(,disconnected)?$/u.exec(progress ?? "") ?? [];

  const phase = phases.get(stage);

  if (phase === undefined || (uncertain && phase.outcome)) return null;

  if (phase.outcome === "completed" && result === "no-output")
    return {
      phase: { ...phase, label: "No output", outcome: "noOutput" },
      uncertain: false,
    };

  if (phase === writing && result === "delayed")
    return {
      phase: { label: "Reply delayed", stage: "delayed" },
      uncertain: uncertain !== undefined,
    };

  return { phase, uncertain: uncertain !== undefined };
}

/** What one officer last reported on a request. */
export interface OfficerProgress {
  readonly officer: string;
  readonly label: string;
  readonly stage: RequestStage;
  readonly active: boolean;
  /** When the officer reported it. */
  readonly reported: number;
  /** It may be out of date: reported before we lost touch, or uncertain. */
  readonly stale: boolean;
  /** From when it is out of date unless the officer reports again. */
  readonly staleFrom: number | null;
  /** How the request ended; null while it runs. */
  readonly outcome: RequestOutcome | null;
  /** From the request to its end, in milliseconds, once it has ended. */
  readonly took: number | null;
}

export interface RequestProgress {
  /** One for each officer that reported, by name. */
  readonly officers: readonly OfficerProgress[];
  /** The notices themselves, oldest first. */
  readonly notices: readonly ChatLine[];
}

/** A line and what was known when it came. */
export interface HeldLine {
  readonly line: ChatLine;
  /** It came as it was said, and not from history. */
  readonly live: boolean;
  /** The connection that brought it. */
  readonly connection: number;
}

/** One of several officers may go quiet unnoticed, so its progress ages. */
const sharedProgressMs = 5 * 60_000;

const parsedRequests = new WeakMap<ChatLine, readonly string[]>();

/** The folded nicks a line asks something of; none when it is no request. */
function asked(line: ChatLine) {
  const known = parsedRequests.get(line);

  if (known !== undefined) return known;

  const sender = new Set([
    foldName(line.from ?? ""),
    foldName(line.account ?? ""),
  ]);

  const nicks =
    line.id !== null && (line.kind === "message" || line.kind === "action")
      ? addressees(line.text).filter((nick) => !sender.has(nick))
      : [];

  parsedRequests.set(line, nicks);

  return nicks;
}

interface Notice {
  readonly held: HeldLine;
  readonly marker: Marker;
}

/** The report that stands: the first ending, else the newest. */
function standing(notices: readonly Notice[]) {
  const oldestFirst = notices.toSorted(
    (a, b) => a.held.line.time - b.held.line.time,
  );

  return (
    oldestFirst.find(({ marker }) => marker.phase.outcome !== undefined) ??
    oldestFirst.at(-1)
  );
}

function officerProgress(
  request: ChatLine,
  { held, marker }: Notice,
  connection: number | null,
): OfficerProgress {
  const { phase } = marker;
  const { line } = held;
  const ended = phase.outcome !== undefined;
  const stale = !ended && (marker.uncertain || held.connection !== connection);
  const shared = asked(request).length > 1;
  const ages = shared && !ended && phase !== queued && phase !== waiting;
  const took = line.time - request.time;

  return {
    officer: line.from ?? line.account ?? "",
    label:
      phase === waiting && request.own
        ? "Waiting for your answer"
        : phase.label,
    stage: phase.stage,
    active: phase.active ?? false,
    reported: line.time,
    stale,
    staleFrom: ages && !stale ? line.time + sharedProgressMs : null,
    outcome: phase.outcome ?? null,
    took: ended && took >= 0 ? took : null,
  };
}

/**
 * The progress of each request in `lines`, by message ID, and the lines that
 * are left once the believed notices are taken out. `connection` is the one
 * open now, or null: what an earlier one brought may be out of date.
 */
export function readRequests(
  lines: readonly HeldLine[],
  connection: number | null,
) {
  const requests = new Map(
    lines.flatMap(({ line }) =>
      line.id !== null && asked(line).length > 0 ? [[line.id, line]] : [],
    ),
  );

  const believed = new Map<string, Notice[]>();
  const rest: HeldLine[] = [];

  for (const held of lines) {
    const { line } = held;

    const marker =
      line.kind === "notice" && !line.own ? readMarker(line) : null;

    const id = line.replyTo ?? "";
    const request = requests.get(id);

    if (
      marker !== null &&
      request !== undefined &&
      asked(request).includes(foldName(line.account ?? ""))
    )
      believed.set(id, [...(believed.get(id) ?? []), { held, marker }]);
    else rest.push(held);
  }

  const progress = new Map<string, RequestProgress>();

  for (const [id, notices] of believed) {
    const request = requests.get(id);

    const byOfficer = Map.groupBy(notices, ({ held }) =>
      foldName(held.line.account ?? ""),
    );

    if (request === undefined) continue;

    progress.set(id, {
      officers: [...byOfficer]
        .toSorted(([a], [b]) => (a < b ? -1 : 1))
        .flatMap(([, reports]) => standing(reports) ?? [])
        .map((report) => officerProgress(request, report, connection)),
      notices: notices.map(({ held }) => held.line),
    });
  }

  return { progress, rest };
}
