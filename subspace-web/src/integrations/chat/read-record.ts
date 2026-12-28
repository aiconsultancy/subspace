/**
 * Which messages for the person they have seen, as Comms counts them. The
 * server keeps one position for a whole channel, and that says nothing about
 * a reply in a thread nobody opened. So this browser keeps, for each channel,
 * from when messages count and which were seen since. It holds IDs and times,
 * never text. Each person has their own, which ends with their session.
 */
import { useServices } from "@/app/services-context.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { externalStore, useExternalStore } from "@/lib/external-store.ts";
import { isRecord } from "@/lib/is-record.ts";
import { oncePer } from "@/lib/once-per.ts";
import { readStored, writeStored } from "@/lib/storage.ts";

import { placeKey } from "./chat-place.ts";

import type { Services } from "@/app/services.ts";
import type { ChatLine } from "@/lib/irc/model.ts";
import type { ChatPlace } from "./chat-place.ts";

/** What the person has seen of a channel. */
export interface ChannelRead {
  /** What was said up to then counts as read, in milliseconds. */
  readonly since: number;
  /** The times of the messages seen since, by message ID. */
  readonly seen: ReadonlyMap<string, number>;
}

type Channels = ReadonlyMap<string, ChannelRead>;

/** Where a channel's record starts. */
export interface ReadStart extends ChatPlace {
  /** What was said up to then counts as read, in milliseconds. */
  readonly since: number;
}

/** Messages of a channel that the person has seen. */
export interface SeenLines extends ChatPlace {
  readonly lines: readonly ChatLine[];
}

/** Where a person's record is kept. */
export const readRecordKey = (personId: string) =>
  `subspace.chat.read.${personId}`;

/** The most messages kept for a channel; anything older then counts as read. */
export const mostSeen = 500;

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

function createReadRecord(personId: string) {
  const storageKey = readRecordKey(personId);
  const load = () => parse(readStored("local", storageKey) ?? "{}");
  const channels = externalStore(load());

  const change = (changed: Channels) => {
    if (changed.size === 0) return;

    channels.set(new Map([...channels.get(), ...changed]));
    writeStored("local", storageKey, format(channels.get()));
  };

  // Another tab saw something, or its session ended.
  globalThis.addEventListener("storage", ({ key }) => {
    if (key === storageKey || key === null) channels.set(load());
  });

  return {
    channels,
    /** Undefined until the channel's record has started. */
    get: (place: ChatPlace) => channels.get().get(placeKey(place)),
    /** Starts each channel's record, once: what comes after `since` counts. */
    start: (starts: readonly ReadStart[]) => {
      change(
        new Map(
          starts.flatMap(({ since, ...place }) => {
            const key = placeKey(place);

            return channels.get().has(key)
              ? []
              : [[key, { since, seen: new Map() }]];
          }),
        ),
      );
    },
    /** Notes that the person has seen these messages. */
    see: (seen: readonly SeenLines[]) => {
      const changed = new Map<string, ChannelRead>();

      for (const { lines, ...place } of seen) {
        const key = placeKey(place);
        const read = changed.get(key) ?? channels.get().get(key);

        const fresh = lines.flatMap(({ id, own, time }) =>
          id === null || own || read === undefined || time <= read.since
            ? []
            : [[id, time] as const],
        );

        if (read !== undefined && fresh.some(([id]) => !read.seen.has(id)))
          changed.set(
            key,
            bounded({ ...read, seen: new Map([...read.seen, ...fresh]) }),
          );
      }

      change(changed);
    },
    clear: () => {
      channels.set(new Map());
      writeStored("local", storageKey, null);
    },
  };
}

type ReadRecord = ReturnType<typeof createReadRecord>;

const recordsOf = oncePer<Services, Map<string, ReadRecord>>(() => new Map());

/** A person's record for these services, forgotten when their session ends. */
export function readRecordFor(services: Services, personId: string) {
  const records = recordsOf(services);
  const existing = records.get(personId);

  if (existing !== undefined) return existing;

  const record = createReadRecord(personId);

  records.set(personId, record);
  services.sessionResets.register(record.clear);

  return record;
}

/** The record of who is signed in; renders on any change to it. */
export function useReadRecord() {
  const services = useServices();
  const record = readRecordFor(services, useIdentity().me.userId);

  useExternalStore(record.channels);

  return record;
}
