/** Where a client is in the update stream. Clients keep it as text and never read it. */
export type Position = {
  /** The listening session of one API process that numbered the notices. */
  readonly run: string;
  /** The client has every event up to this notice. */
  readonly seq: number;
  /** The fingerprint of the access that the client last heard of. Empty when it heard of none. */
  readonly access: string;
};

const positionText = /^([0-9a-f]{12})\.(\d{1,15})\.([0-9a-z]*)$/;

export const formatPosition = ({ run, seq, access }: Position) => `${run}.${seq}.${access}`;

/** Undefined for any text that is not a position, such as one of another API version. */
export function parsePosition(text = ""): Position | undefined {
  const [, run, seq, access = ""] = positionText.exec(text) ?? [];
  return run === undefined ? undefined : { run, seq: Number(seq), access };
}

const recentCount = 4096;
const recentMs = 600_000;

/** Numbers the notices of one listening session and keeps the last ones, for clients that reconnect. */
export function recentNotices<A extends object>(now: () => number) {
  const run = crypto.randomUUID().slice(-12);
  const kept: (A & { readonly seq: number })[] = [];
  const times: number[] = [];
  let seq = 0;
  return {
    run,
    last: () => seq,
    add(data: A) {
      const notice = { ...data, seq: ++seq };
      kept.push(notice);
      times.push(now());
      while (kept.length > recentCount || times[0]! < now() - recentMs) {
        kept.shift();
        times.shift();
      }
      return notice;
    },
    /** Every notice after the position, or undefined when some are not known. */
    after(from: Position) {
      const missed = seq - from.seq;
      if (from.run !== run || missed < 0 || missed > kept.length) return;
      return kept.slice(kept.length - missed);
    },
  };
}
