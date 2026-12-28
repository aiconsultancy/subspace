import type { IrcMessage } from "./message.ts";

/** Messages the server grouped, in order; a group may hold others. */
export interface Batch {
  readonly type: string;
  readonly params: readonly string[];
  /** The tags of the message that opened it, which describe the whole. */
  readonly opening: IrcMessage;
  readonly items: readonly (Batch | IrcMessage)[];
}

interface OpenBatch extends Batch {
  readonly items: (Batch | IrcMessage)[];
  readonly parent: OpenBatch | undefined;
}

export const isBatch = (item: Batch | IrcMessage): item is Batch =>
  "items" in item;

/** Collects the server's batches until each is whole. */
export class Batches {
  private readonly open = new Map<string, OpenBatch>();

  /**
   * What `message` completes: itself when it is in no batch, the batch it
   * closes, or null while a batch is still open.
   */
  public take(message: IrcMessage): Batch | IrcMessage | null {
    const parent = this.open.get(message.tags.get("batch") ?? "");

    if (message.command !== "BATCH") {
      if (parent === undefined) return message;

      parent.items.push(message);

      return null;
    }

    const [reference = "", type = "", ...params] = message.params;
    const name = reference.slice(1);

    if (reference.startsWith("+")) {
      this.open.set(name, {
        type,
        params,
        opening: message,
        items: [],
        parent,
      });

      return null;
    }

    const batch = this.open.get(name);

    this.open.delete(name);

    if (batch?.parent === undefined) return batch ?? null;

    batch.parent.items.push(batch);

    return null;
  }
}

/**
 * The one message a `draft/multiline` batch carries. The batch's own tags
 * describe it; of the first piece only what the server added is kept.
 */
export function joinMultiline({ opening, params, items }: Batch): IrcMessage {
  const pieces = items.flatMap((item) => (isBatch(item) ? [] : [item]));
  const [first] = pieces;

  const text = pieces
    .map((piece, index) => {
      const joined = index === 0 || piece.tags.has("draft/multiline-concat");

      return (joined ? "" : "\n") + (piece.params.at(-1) ?? "");
    })
    .join("");

  const added = [...(first?.tags ?? [])].filter(
    ([key]) => !key.startsWith("+"),
  );

  return {
    tags: new Map([...added, ...opening.tags]),
    source: first?.source ?? opening.source,
    command: first?.command ?? "PRIVMSG",
    params: [params[0] ?? "", text],
  };
}
