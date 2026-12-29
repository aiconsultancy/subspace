interface Sessions {
  readonly scope: () => { readonly current: boolean };
}

interface Turn {
  readonly session: ReturnType<Sessions["scope"]>;
  /** The version that each write of ours made of the one it was sent on. */
  readonly made: Map<number, number>;
  /** Resolves once the last write is answered, however it is. */
  last: Promise<void>;
}

const turns = new WeakMap<Sessions, Map<string, Turn>>();

function turnOf(sessions: Sessions, record: string) {
  const records = turns.get(sessions) ?? new Map<string, Turn>();
  const known = records.get(record);

  if (known?.session.current) return known;

  const turn = {
    session: sessions.scope(),
    made: new Map<number, number>(),
    last: Promise.resolve(),
  };

  turns.set(sessions, records.set(record, turn));

  return turn;
}

/** The version that our own writes, and nobody else's, have made of `version`. */
function ownVersion({ made }: Turn, version: number) {
  let own = version;

  for (let next = made.get(own); next !== undefined; next = made.get(own))
    own = next;

  return own;
}

/**
 * Sends a write to a record once our writes before it are answered, on the
 * version that they made of the one it was confirmed on. A change by someone
 * else in between is still refused. One that waits as the session ends is
 * never sent.
 */
export async function writeInTurn<Result extends { readonly version: number }>(
  sessions: Sessions,
  record: string,
  version: number,
  send: (version: number) => Promise<Result>,
) {
  const turn = turnOf(sessions, record);
  const { last } = turn;
  const { promise: answered, resolve } = Promise.withResolvers<void>();
  turn.last = answered;
  await last;

  try {
    if (!turn.session.current) throw new Error("The session ended first.");

    const own = ownVersion(turn, version);
    const result = await send(own);

    // An answer that changed nothing leads nowhere.
    if (result.version > own) turn.made.set(own, result.version);

    return result;
  } finally {
    resolve();
  }
}
