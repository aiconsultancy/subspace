/**
 * Which messages for the person they have seen, as Comms counts them. The
 * server keeps one position for a whole channel, and that says nothing about
 * a reply in a thread nobody opened. So this browser keeps, for each channel,
 * from when messages count and which were seen since. It holds IDs and times,
 * never text, and ends with the session.
 */
import { useSyncExternalStore } from "react";

import { useServices } from "@/app/services-context.ts";
import { foldName } from "@/lib/irc/message.ts";
import { isRecord } from "@/lib/is-record.ts";
import { readStored, writeStored } from "@/lib/storage.ts";

import type { Services } from "@/app/services.ts";
import type { ChatLine } from "@/lib/irc/model.ts";

/** What the person has seen of a channel. */
export interface ChannelRead {
  /** What was said up to then counts as read, in milliseconds. */
  readonly since: number;
  /** The times of the messages seen since, by message ID. */
  readonly seen: ReadonlyMap<string, number>;
}

type Channels = ReadonlyMap<string, ChannelRead>;

/** Where the record is kept. */
export const readRecordKey = "subspace.chat.read";

/** The most messages kept for a channel; anything older then counts as read. */
export const mostSeen = 500;

const keyOf = (fleetId: string, channel: string) =>
  `${fleetId} ${foldName(channel)}`;

function parseChannel(value: unknown): ChannelRead | null {
  if (!isRecord(value) || !isRecord(value["seen"])) return null;

  const { since, seen } = value;

  return typeof since === "number"
    ? {
        since,
        seen: new Map(
          Object.entries(seen).flatMap(([id, time]) =>
            typeof time === "number" ? [[id, time]] : [],
          ),
        ),
      }
    : null;
}

function parse(text: string): Channels {
  try {
    const value: unknown = JSON.parse(text);

    return new Map(
      Object.entries(isRecord(value) ? value : {}).flatMap(([key, item]) => {
        const read = parseChannel(item);

        return read === null ? [] : [[key, read]];
      }),
    );
  } catch {
    return new Map();
  }
}

const format = (channels: Channels) =>
  JSON.stringify(
    Object.fromEntries(
      [...channels].map(([key, { since, seen }]) => [
        key,
        { since, seen: Object.fromEntries(seen) },
      ]),
    ),
  );

function bounded({ since, seen }: ChannelRead): ChannelRead {
  const newestFirst = [...seen].toSorted(([, a], [, b]) => b - a);
  const from = Math.max(since, newestFirst[mostSeen]?.[1] ?? 0);

  return {
    since: from,
    seen: new Map(newestFirst.filter(([, time]) => time > from)),
  };
}

function createReadRecord() {
  let channels: Channels = new Map();
  let version = 0;
  const listeners = new Set<() => void>();

  const show = (next: Channels) => {
    channels = next;
    version += 1;

    for (const listener of listeners) listener();
  };

  const set = (key: string, read: ChannelRead) => {
    show(new Map(channels).set(key, bounded(read)));
    writeStored("local", readRecordKey, format(channels));
  };

  const load = () => {
    show(parse(readStored("local", readRecordKey) ?? "{}"));
  };

  load();

  // Another tab saw something, or its session ended.
  globalThis.addEventListener("storage", ({ key }) => {
    if (key === readRecordKey || key === null) load();
  });

  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
    /** A number that changes whenever the record does. */
    getVersion: () => version,
    /** Undefined until the channel's record has started. */
    get: (fleetId: string, channel: string) =>
      channels.get(keyOf(fleetId, channel)),
    /** Starts a channel's record, once: what comes after `since` counts. */
    start: (fleetId: string, channel: string, since: number) => {
      const key = keyOf(fleetId, channel);

      if (!channels.has(key)) set(key, { since, seen: new Map() });
    },
    /** Notes that the person has seen these messages. */
    see: (fleetId: string, channel: string, lines: readonly ChatLine[]) => {
      const key = keyOf(fleetId, channel);
      const read = channels.get(key);

      if (read === undefined) return;

      const fresh = lines.flatMap(({ id, own, time }) =>
        id === null || own || time <= read.since || read.seen.has(id)
          ? []
          : [[id, time] as const],
      );

      if (fresh.length > 0)
        set(key, { ...read, seen: new Map([...read.seen, ...fresh]) });
    },
    clear: () => {
      show(new Map());
      writeStored("local", readRecordKey, null);
    },
  };
}

type ReadRecord = ReturnType<typeof createReadRecord>;

const records = new WeakMap<Services, ReadRecord>();

/** The record for these services, forgotten when the session ends. */
export function readRecordFor(services: Services): ReadRecord {
  const existing = records.get(services);

  if (existing !== undefined) return existing;

  const record = createReadRecord();

  records.set(services, record);
  services.sessionResets.register(record.clear);

  return record;
}

/** The session's record; renders on any change to it. */
export function useReadRecord() {
  const record = readRecordFor(useServices());

  useSyncExternalStore(record.subscribe, record.getVersion);

  return record;
}
