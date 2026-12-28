import { describe, expect, it, vi } from "vitest";

import { createAccessResets } from "@/app/access-resets.ts";

import { writeInTurn } from "./write-in-turn.ts";

interface Answer {
  readonly version: number;
}

type Send = (version: number) => Promise<Answer>;

/** Records the version that each write is sent on, and makes the next. */
function record() {
  return vi.fn<Send>(async (version) => ({ version: version + 1 }));
}

/** A session with a first write that was sent and is not answered. */
async function open() {
  const resets = createAccessResets();
  const { promise, resolve, reject } = Promise.withResolvers<Answer>();
  const { promise: started, resolve: start } = Promise.withResolvers<void>();

  const first = writeInTurn(resets, "initiatives/a", 1, async () => {
    start();

    return promise;
  });

  await started;

  return {
    resets,
    first,
    answer: resolve,
    refuse: reject,
    write: async (send: Send, name = "initiatives/a", version = 1) =>
      writeInTurn(resets, name, version, send),
  };
}

describe("writeInTurn", () => {
  it("sends the next on the version that the last one made", async () => {
    const { answer, write } = await open();
    const send = record();
    const both = Promise.all([write(send), write(send)]);
    await Promise.resolve();
    expect(send).not.toHaveBeenCalled();
    answer({ version: 2 });
    await expect(both).resolves.toStrictEqual([{ version: 3 }, { version: 4 }]);
  });

  it("does not hold up a write to another record", async () => {
    const { write } = await open();
    await expect(write(record(), "initiatives/b")).resolves.toStrictEqual({
      version: 2,
    });
  });

  it("sends the next after one that was refused, on the version it had", async () => {
    const { first, refuse, write } = await open();
    const next = write(record());
    refuse(new Error("Refused."));
    await expect(first).rejects.toThrow("Refused.");
    await expect(next).resolves.toStrictEqual({ version: 2 });
  });

  it("follows our own versions only, not one that someone else made", async () => {
    const { answer, write } = await open();
    const send = record();
    answer({ version: 2 });
    await write(send);
    await write(send, "initiatives/a", 5);
    await write(send, "initiatives/a", 4);
    expect(send.mock.calls).toStrictEqual([[2], [5], [4]]);
  });

  it("goes on after an answer that changed nothing", async () => {
    const { answer, write } = await open();
    answer({ version: 1 });
    await expect(write(record())).resolves.toStrictEqual({ version: 2 });
  });

  it("never sends one that waits as the session ends", async () => {
    const { resets, answer, write } = await open();
    const send = record();
    const next = write(send);
    resets.run();
    answer({ version: 2 });
    await expect(next).rejects.toThrow("The session ended first.");
    expect(send).not.toHaveBeenCalled();
    // The next person's do not wait for it, nor build on it.
    await expect(write(send)).resolves.toStrictEqual({ version: 2 });
  });
});
