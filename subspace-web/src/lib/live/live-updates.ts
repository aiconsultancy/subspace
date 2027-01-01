import { AuthenticationRequiredError } from "@/lib/auth/adapter.ts";
import { backoffMs } from "@/lib/backoff.ts";
import { isRecord } from "@/lib/is-record.ts";
import { toApiError } from "@/lib/api/errors.ts";

import type { SseEvent } from "./sse-parser.ts";
import type { UpdateTransport } from "./transport.ts";

/**
 * - `off`: not started.
 * - `idle`: started, but nothing is watched (and no access-only stream).
 * - `connecting`: opening the first connection.
 * - `live`: connected.
 * - `reconnecting`: the stream ended; opening a new one.
 * - `unavailable`: an attempt failed, or ended before the server was ready.
 *   It stays through each retry until the server is ready.
 */
export type LiveStatus =
  | "connecting"
  | "idle"
  | "live"
  | "off"
  | "reconnecting"
  | "unavailable";

/**
 * The API's names for what happened to an issue. The OpenAPI document gives
 * them as text only, so this list follows `eventAction` in the API.
 */
export type IssueChangeAction =
  | "commentCreated"
  | "commentDeleted"
  | "commentEdited"
  | "commentResolutionChanged"
  | "decisionLogged"
  | "issueArchived"
  | "issueCreated"
  | "issueMoved"
  | "issueTodoCompleted"
  | "issueTodoCreated"
  | "issueTodoDeleted"
  | "issueTodoReopened"
  | "issueTodosReordered"
  | "issueTodoUpdated"
  | "issueUnarchived"
  | "issueUpdated"
  | "pullRequestLinked"
  | "pullRequestUpdated";

/** The `issueChanged` payload: a hint to refetch, not the new state. */
export interface IssueChange {
  readonly projectKey: string;
  readonly issueId: string;
  readonly identifier: string;
  readonly parentIdentifier: string | null;
  readonly version: number;
  /** One of `IssueChangeAction`, or a name that a newer API added. */
  readonly action: string;
  readonly actorType: string;
  readonly occurredAt: string;
}

export type LiveEvent =
  /**
   * Connected. `reconnected`: refetch, as events may be lost or the regular
   * read of everything is due (`fullReadMs`).
   */
  | { readonly type: "ready"; readonly reconnected: boolean }
  | {
      readonly type: "notificationsChanged" | "channelStatusChanged";
      readonly data: unknown;
    }
  | { readonly type: "issueChanged"; readonly change: IssueChange }
  | {
      readonly type: "decisionChanged";
      readonly decisionId: string | null;
      readonly identifier: string | null;
      /** What happened, such as `comment.created`; null from an API that does not say. */
      readonly action: string | null;
    }
  | { readonly type: "projectEvidenceChanged"; readonly projectKey: string }
  /** A comment on a project or initiative document, or without a comment's ID a new revision of one. */
  | {
      readonly type: "documentChanged";
      readonly documentId: string;
      readonly commentId: string | null;
    }
  /** Access changed; identity is already reloaded. Refetch everything. */
  | { readonly type: "accessChanged" }
  /** The lists of projects, initiatives, fleets or people changed for somebody who sees them all. */
  | { readonly type: "directoryChanged" };

/** The API accepts at most this many projects per stream. */
export const maxWatchedProjects = 64;

const keyChangeDebounceMs = 250;
const backoffMaxMs = 30_000;
const unauthorisedLimit = 3;

/**
 * How long before the stream first covers a project a page can have read it:
 * cached data shows for up to a minute without another read, and the page
 * learns its projects from a read of its own.
 */
export const readAheadMs = 120_000;

/**
 * How long the stream resumes before its next renewal, up to three minutes
 * later, reads everything again: the safety net for what has no event, such
 * as names, workflow states, uploads and new people.
 */
export const fullReadMs = 900_000;

/** The server sends a keepalive every 15 s; three missed means the stream is dead. */
export const stallTimeoutMs = 45_000;

export interface LiveUpdatesOptions {
  readonly transport: UpdateTransport;
  /** The position that the last reply with the identity gave, if it did: pages read after it. */
  readonly startPosition?: () => string | null;
  /** Reloads identity quietly (after `accessChanged`). */
  readonly reloadIdentity: () => Promise<void>;
  /** Scoped sessions need their access watch immediately. Other sessions can wait for page watchers. */
  readonly waitForProjects?: () => boolean;
  readonly accessOnlyAllowed: () => boolean;
  /** The keys of readable projects as loaded, or null when unknown. */
  readonly readableKeys: () => ReadonlySet<string> | null;
  /** Reloads the project directory and returns the readable keys. */
  readonly reloadReadableKeys: () => Promise<ReadonlySet<string> | null>;
  /**
   * The API refused the stream's token again and again. The session
   * decides: when it ends, it stops this stream; otherwise the stream
   * keeps retrying.
   */
  readonly onUnauthorised: () => void;
  /** The API says the person waits for initiative access. */
  readonly onAccessRequired: () => void;
  readonly random?: () => number;
}

type Listener<T> = (value: T) => void;

/* The hint only needs a project and an identifier to be useful. */
function isIssueChange(value: unknown): value is IssueChange {
  if (!isRecord(value)) return false;

  const { projectKey, identifier } = value;

  return typeof projectKey === "string" && typeof identifier === "string";
}

function parseChange(data: string) {
  try {
    const value: unknown = JSON.parse(data);

    if (isRecord(value)) return value;
  } catch {
    // A malformed hint is ignored.
  }

  return null;
}

interface Connection {
  sawReady: boolean;
  readonly keys: readonly string[];
}

/**
 * One live connection to `GET /api/v1/updates` for the whole app. Pages say
 * which projects they show with `watch` and react to `subscribe`d events.
 * The connection covers the union of watched keys (at most 64) and opens
 * again when new keys need coverage. A live superset can serve a narrower
 * watch until the next reconnect. With no keys a signed-in client still receives
 * badge events and access changes.
 *
 * Each event has an ID, and a new connection sends one, so that the server can
 * send what was missed. Then a renewal, or a change of projects, is no reason
 * to read anything again, until the regular read of everything is due.
 *
 * A 404 means a watched project is archived or unreadable. Keys the loaded
 * directory already leaves out are dropped quietly. Otherwise the first 404
 * for a key set reloads identity and raises `accessChanged`, then the
 * directory reloads and the keys it no longer lists are dropped, so other
 * pages stay live. A dropped key comes back when the directory lists it
 * again or nobody watches it any more.
 */
export class LiveUpdates {
  readonly #options: LiveUpdatesOptions;
  readonly #watchers = new Map<number, readonly string[]>();
  readonly #eventListeners = new Set<Listener<LiveEvent>>();
  readonly #statusListeners = new Set<() => void>();
  #keys: readonly string[] = [];
  #unreadable = new Set<string>();
  #status: LiveStatus = "off";
  #badges = false;
  #nextWatcher = 1;
  #holders = 0;
  #running = false;
  #controller: AbortController | null = null;
  #scopeTimer: ReturnType<typeof setTimeout> | null = null;
  #connectedKeys: readonly string[] = [];
  /**
   * The IDs received, with the time by a clock that nobody sets: those of the
   * last `readAheadMs` and one before. The last covers the connected keys.
   */
  #positions: { readonly id: string; readonly at: number }[] = [];
  /** From when a `ready` reads everything again, also when it resumed. */
  #fullReadAt = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #stallTimer: ReturnType<typeof setTimeout> | null = null;
  #attempt = 0;
  #failures = 0;
  #unauthorised = 0;
  #connectedBefore = false;
  #notFoundAnnounced: string | null = null;

  public constructor(options: LiveUpdatesOptions) {
    this.#options = options;
  }

  public readonly subscribeStatus = (listener: () => void) => {
    this.#statusListeners.add(listener);

    return () => {
      this.#statusListeners.delete(listener);
    };
  };

  public readonly getStatus = () => this.#status;

  /**
   * Older servers do not advertise direct count events. A renewal changes
   * nothing here, or the checks that wait for two minutes would start again.
   */
  public readonly hasBadges = () =>
    this.#badges &&
    (this.#status === "live" || this.#status === "reconnecting");

  /** The project keys the stream covers now. */
  public get projectKeys() {
    return this.#keys;
  }

  /** Listens to events; returns the function that stops listening. */
  public subscribe(listener: Listener<LiveEvent>) {
    this.#eventListeners.add(listener);

    return () => {
      this.#eventListeners.delete(listener);
    };
  }

  /** Adds project keys to the stream until the returned function runs. */
  public watch(projectKeys: readonly string[]) {
    const id = this.#nextWatcher++;

    this.#watchers.set(
      id,
      projectKeys.flatMap((key) => {
        const normal = key.trim().toUpperCase();

        return normal === "" ? [] : [normal];
      }),
    );
    this.#keysChanged();

    return () => {
      if (this.#watchers.delete(id)) this.#keysChanged();
    };
  }

  /** Holds the connection open until the returned function runs. */
  public start() {
    this.#holders += 1;
    this.#open();
    let released = false;

    return () => {
      if (released) return;

      released = true;
      this.#holders = Math.max(0, this.#holders - 1);

      if (this.#holders === 0) this.#close();
    };
  }

  /** Closes the connection whoever holds it (sign-out). */
  public stop() {
    this.#close();
  }

  /**
   * The access mode or directory changed: reconsider the stream. It opens
   * again only when the stream it would open differs from the current one:
   * a project left out as unreadable is readable again, or, with nothing
   * watched, an access-only stream is now wanted or no longer allowed.
   */
  public refresh() {
    if (!this.#running) return;

    const readable = this.#options.readableKeys();

    if (readable && [...this.#unreadable].some((key) => readable.has(key))) {
      this.#unreadable = new Set(
        [...this.#unreadable].filter((key) => !readable.has(key)),
      );
      this.#keysChanged();

      return;
    }

    if (this.#keys.length > 0) return;

    const accessOnly = this.#options.accessOnlyAllowed();

    if (accessOnly === (this.#status === "idle")) this.#schedule(0);
  }

  /** Tells listeners that access changed outside the stream. */
  public announceAccessChanged() {
    this.#emit({ type: "accessChanged" });
  }

  #open() {
    if (this.#running) return;

    this.#running = true;
    this.#connectedBefore = false;
    this.#notFoundAnnounced = null;
    this.#connectedKeys = [];

    this.#startAt(this.#options.startPosition?.());

    this.#failures = 0;
    this.#unauthorised = 0;
    // Give the page time to register projects before opening a badge-only stream.
    this.#schedule(
      this.#keys.length === 0 && this.#options.waitForProjects?.()
        ? keyChangeDebounceMs
        : 0,
    );
  }

  #close() {
    this.#running = false;
    this.#clearTimers();
    this.#abort();
    this.#setStatus("off");
  }

  #keysChanged() {
    // Should there be too many, a page of one project comes before what
    // follows them all, such as a count.
    const union = new Set(
      [...this.#watchers.values()]
        .toSorted((one, other) => one.length - other.length)
        .flat(),
    );

    this.#unreadable = new Set(
      [...this.#unreadable].filter((key) => union.has(key)),
    );

    const wanted = [...union].filter((key) => !this.#unreadable.has(key));
    const next = wanted.slice(0, maxWatchedProjects).toSorted();

    if (wanted.length > maxWatchedProjects)
      console.warn(
        `Live updates cover the first ${maxWatchedProjects} of ${wanted.length} watched projects.`,
      );

    if (next.join(",") === this.#keys.join(",")) return;

    this.#keys = next;

    if (this.#running) {
      this.#failures = 0;

      // Route transitions briefly remove all watchers. Keep the healthy stream
      // until the new page declares its scope. A narrower page is covered
      // until the next normal reconnect, when the subscription shrinks.
      if (
        this.#status === "live" &&
        this.#controller &&
        !this.#controller.signal.aborted
      ) {
        if (this.#scopeTimer !== null) clearTimeout(this.#scopeTimer);
        this.#scopeTimer = null;

        if (
          (next.length > 0 || this.hasBadges()) &&
          next.every((key) => this.#connectedKeys.includes(key))
        )
          return;
        this.#scopeTimer = setTimeout(() => {
          this.#schedule(0);
        }, keyChangeDebounceMs);
      } else this.#schedule(keyChangeDebounceMs);
    }
  }

  #schedule(delayMs: number) {
    this.#clearTimers();
    this.#abort();
    this.#attempt += 1;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#connect();
    }, delayMs);
  }

  async #connect() {
    if (!this.#running) return;

    const keys = this.#keys;

    if (keys.length === 0 && !this.#options.accessOnlyAllowed()) {
      this.#setStatus("idle");

      return;
    }

    const controller = new AbortController();
    const connection: Connection = { sawReady: false, keys };

    this.#controller = controller;

    if (this.#status !== "unavailable")
      this.#setStatus(this.#connectedBefore ? "reconnecting" : "connecting");

    this.#watchStall(controller);

    try {
      await this.#options.transport.open({
        projectKeys: keys,
        after: this.#positionFor(keys),
        signal: controller.signal,
        onEvent: (event) => {
          this.#handle(event, controller, connection);
        },
        onActivity: () => {
          this.#watchStall(controller);
        },
      });

      if (controller.signal.aborted && this.#controller !== controller) return;

      // The server ends every stream within three minutes; open the next one.
      // One that hung or closed before it was ready has failed.
      this.#controller = null;
      this.#setStatus(connection.sawReady ? "reconnecting" : "unavailable");
      this.#schedule(connection.sawReady ? 0 : this.#nextBackoff());
    } catch (error) {
      if (controller.signal.aborted && this.#controller !== controller) return;

      this.#controller = null;
      this.#handleFailure(error, keys);
    }
  }

  /** Everything that a page shows is read after this event. */
  #startAt(id: string | null | undefined) {
    this.#positions = id ? [{ id, at: -Infinity }] : [];
  }

  /** Finds the newest event from before a page can have read what it shows. */
  #aheadOfReads() {
    const before = performance.now() - readAheadMs;

    return this.#positions.findLastIndex(({ at }) => at <= before);
  }

  /**
   * The event to go on from: the last one. For a project that is new to the
   * stream an earlier one comes first, and the last then only says which
   * access the client knows.
   */
  #positionFor(keys: readonly string[]) {
    const last = this.#positions.at(-1)?.id;

    if (keys.every((key) => this.#connectedKeys.includes(key))) return last;

    const earlier = this.#positions[this.#aheadOfReads()]?.id ?? "";

    return last === undefined || last === earlier ? last : `${earlier},${last}`;
  }

  /** Aborts a connection that has been silent for too long; it then reconnects. */
  #watchStall(controller: AbortController) {
    if (this.#stallTimer !== null) clearTimeout(this.#stallTimer);

    this.#stallTimer = setTimeout(() => {
      this.#stallTimer = null;

      if (this.#controller === controller) controller.abort();
    }, stallTimeoutMs);
  }

  #handle(
    event: SseEvent,
    controller: AbortController,
    connection: Connection,
  ) {
    if (controller.signal.aborted) return;

    const data = parseChange(event.data);

    if (event.event === "accessChanged") this.#startAt(event.id);
    else if (event.id) {
      this.#positions.splice(0, this.#aheadOfReads());
      this.#positions.push({ id: event.id, at: performance.now() });
    }

    switch (event.event) {
      case "ready": {
        this.#badges = data?.["badges"] === true;
        this.#connectedKeys = connection.keys;
        connection.sawReady = true;
        this.#failures = 0;
        this.#unauthorised = 0;

        if (this.#notFoundAnnounced === connection.keys.join(","))
          this.#notFoundAnnounced = null;

        this.#setStatus("live");

        const resumed = data?.["resumed"] === true;
        const now = performance.now();

        const reconnected =
          this.#connectedBefore && (!resumed || now >= this.#fullReadAt);

        // A full stream can leave projects out. A first one that did not
        // resume reads nothing, as the page has just done so: the next reads.
        if (
          connection.keys.length === maxWatchedProjects ||
          (!resumed && !reconnected)
        )
          this.#fullReadAt = 0;
        else if (reconnected || !this.#connectedBefore)
          this.#fullReadAt = now + fullReadMs;

        this.#connectedBefore = true;

        this.#emit({ type: "ready", reconnected });

        break;
      }

      case "notificationsChanged":
      case "channelStatusChanged": {
        if (this.hasBadges()) this.#emit({ type: event.event, data });

        break;
      }

      case "issueChanged": {
        if (isIssueChange(data))
          this.#emit({ type: "issueChanged", change: data });

        break;
      }

      case "decisionChanged": {
        const { decisionId, identifier, action } = data ?? {};

        this.#emit({
          type: "decisionChanged",
          decisionId: typeof decisionId === "string" ? decisionId : null,
          identifier: typeof identifier === "string" ? identifier : null,
          action: typeof action === "string" ? action : null,
        });

        break;
      }

      case "projectEvidenceChanged": {
        const key = data?.["projectKey"];

        if (typeof key === "string")
          this.#emit({ type: "projectEvidenceChanged", projectKey: key });

        break;
      }

      case "documentChanged": {
        const { documentId, commentId } = data ?? {};

        if (typeof documentId === "string")
          this.#emit({
            type: "documentChanged",
            documentId,
            commentId: typeof commentId === "string" ? commentId : null,
          });

        break;
      }

      case "accessChanged": {
        void this.#afterIdentity({ type: "accessChanged" });

        break;
      }

      case "directoryChanged": {
        this.#emit({ type: event.event });

        break;
      }

      default: {
        break;
      }
    }
  }

  /**
   * Reloads identity, then emits: listeners see the new access. When the
   * reload fails the event still goes out, so pages refetch what they show.
   */
  async #afterIdentity(event: LiveEvent) {
    try {
      await this.#options.reloadIdentity();
    } catch {
      // Identity keeps its last good value until the next reload.
    }

    this.#emit(event);
  }

  #handleFailure(error: unknown, keys: readonly string[]) {
    // No token: the session has already ended.
    if (error instanceof AuthenticationRequiredError) {
      this.stop();

      return;
    }

    const failure = toApiError(error);

    this.#setStatus("unavailable");

    switch (failure.kind) {
      case "accessRequired": {
        this.#options.onAccessRequired();
        break;
      }

      case "unauthorised": {
        this.#unauthorised += 1;

        if (this.#unauthorised >= unauthorisedLimit) {
          this.#unauthorised = 0;
          this.#options.onUnauthorised();

          if (!this.#running) return;
        }

        break;
      }

      case "notFound": {
        void this.#leaveOutUnreadable(keys);

        return;
      }

      case "invalid": {
        // The key set is invalid; wait until it changes.
        console.warn("The update stream refused the watched projects.", keys);

        return;
      }

      default: {
        break;
      }
    }

    this.#schedule(this.#nextBackoff());
  }

  /**
   * After a 404: leaves out the keys that are no longer readable, then
   * reconnects with back-off, whether or not identity and the directory
   * could be reloaded. A reload that fails (a brief outage) leaves the keys
   * as they are; the next 404 tries again.
   */
  async #leaveOutUnreadable(keys: readonly string[]) {
    const attempt = this.#attempt;

    try {
      await this.#dropUnreadable(keys);
    } catch {
      // Nothing was reloaded; the next connection asks again.
    }

    if (this.#running && attempt === this.#attempt)
      this.#schedule(this.#nextBackoff());
  }

  async #dropUnreadable(keys: readonly string[]) {
    const known = this.#options.readableKeys();
    const expected = known ? keys.filter((key) => !known.has(key)) : [];

    if (expected.length > 0) {
      this.#leaveOut(expected);

      return;
    }

    if (this.#notFoundAnnounced !== keys.join(",")) {
      this.#notFoundAnnounced = keys.join(",");
      await this.#options.reloadIdentity();
      // Everything is read after this. From the last event the API would say it again.
      this.#startAt(this.#options.startPosition?.());
      this.#emit({ type: "accessChanged" });
    }

    const readable = await this.#options.reloadReadableKeys();

    if (!this.#running) return;

    const gone = readable ? keys.filter((key) => !readable.has(key)) : [];

    if (gone.length > 0) this.#leaveOut(gone);
  }

  #leaveOut(keys: readonly string[]) {
    this.#unreadable = new Set([...this.#unreadable, ...keys]);
    this.#keysChanged();
  }

  #nextBackoff() {
    const wait = backoffMs(this.#failures, backoffMaxMs, this.#options.random);

    this.#failures += 1;

    return wait;
  }

  #emit(event: LiveEvent) {
    if (!this.#running) return;

    for (const listener of this.#eventListeners) listener(event);
  }

  #setStatus(status: LiveStatus) {
    if (this.#status === status) return;

    this.#status = status;

    for (const listener of this.#statusListeners) listener();
  }

  #abort() {
    const controller = this.#controller;

    this.#controller = null;
    controller?.abort();
  }

  #clearTimers() {
    if (this.#scopeTimer !== null) clearTimeout(this.#scopeTimer);
    this.#scopeTimer = null;

    if (this.#timer !== null) clearTimeout(this.#timer);

    if (this.#stallTimer !== null) clearTimeout(this.#stallTimer);

    this.#timer = null;
    this.#stallTimer = null;
  }
}
