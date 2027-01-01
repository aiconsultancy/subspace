/**
 * The mock API's state: who is signed in, which API generation it imitates,
 * how slow it is, which failures to inject next, and a bus for live events.
 * Handlers read it; the mock tools, the URL and tests change it.
 */
import { isRecord } from "@/lib/is-record.ts";
import { readStored, writeStored } from "@/lib/storage.ts";

import { resetMockPairing } from "./pairing-state.ts";

/** Who the mock signs in as. */
export type Persona = (typeof personas)[number];

/**
 * Which API the mock imitates:
 * - `accessContract`: scoped initiative access with roles (the default);
 * - `organisation`: the access contract in organisation mode, as deployed
 *   where everyone in the organisation sees every initiative.
 */
export type ApiMode = "accessContract" | "organisation";

/**
 * How people sign in, which `/config.json` reports:
 * - `dev`: development sign-in only (the default);
 * - `pairing`: workstation pairing only, as a pairing deployment is;
 * - `both`: development sign-in and pairing.
 */
export type AuthMode = "both" | "dev" | "pairing";

/** A failure to answer with instead of the normal response. */
export interface MockFailure {
  /** 0 is a network failure; otherwise the HTTP status. */
  readonly status: 0 | 403 | 409 | 422 | 500 | 503;
  /** Matches when the request path contains this text. */
  readonly path: string;
  /** Matches one method only (upper case), or any when null. */
  readonly method: string | null;
}

/** An event for the mock live stream, in the API's wire format. */
export interface MockLiveEvent {
  readonly event:
    | "accessChanged"
    | "documentChanged"
    | "issueChanged"
    | "projectEvidenceChanged";
  readonly data: Readonly<Record<string, unknown>>;
  readonly trackerProjectKey?: string;
}

export const personas = [
  "admin",
  "contributor",
  "viewer",
  "waiting",
  "owner",
  "project-admin",
  "one-project",
  "many-projects",
] as const;

export const apiModes: readonly ApiMode[] = ["accessContract", "organisation"];

export const authModes: readonly AuthMode[] = ["dev", "pairing", "both"];

const failureStatuses = [0, 403, 409, 422, 500, 503] as const;

interface State {
  persona: Persona;
  api: ApiMode;
  auth: AuthMode;
  latencyMs: number;
  failures: MockFailure[];
}

const storageKey = "subspace.mock";

function initialState(): State {
  return {
    persona: "admin",
    api: "accessContract",
    auth: "dev",
    latencyMs: 0,
    failures: [],
  };
}

let state = initialState();
const liveListeners = new Set<(event: MockLiveEvent) => void>();

export function readPersona(value: unknown): Persona | undefined {
  return personas.find((persona) => persona === value);
}

export function readApiMode(value: unknown): ApiMode | undefined {
  return apiModes.find((mode) => mode === value);
}

export function readAuthMode(value: unknown): AuthMode | undefined {
  return authModes.find((mode) => mode === value);
}

function readFailureStatus(value: unknown) {
  return failureStatuses.find((status) => String(status) === value);
}

/** Storage can be blocked; the choice then lasts for this page only. */
function save() {
  writeStored(
    "session",
    storageKey,
    JSON.stringify({
      persona: state.persona,
      api: state.api,
      auth: state.auth,
    }),
  );
}

/** The current state, for handlers. */
export function mockState(): Readonly<Omit<State, "failures">> {
  return state;
}

export function setPersona(persona: Persona) {
  state = { ...state, persona };
  save();
}

export function setApiMode(api: ApiMode) {
  state = { ...state, api };
  save();
}

export function setAuthMode(auth: AuthMode) {
  state = { ...state, auth };
  save();
}

export function setLatency(latencyMs: number) {
  state = { ...state, latencyMs: Math.max(0, Math.round(latencyMs)) };
}

/** Answers the next matching request with a failure, once. */
export function failNext(failure: MockFailure) {
  state = { ...state, failures: [...state.failures, failure] };
}

/** Takes the first queued failure that matches the request, if any. */
export function takeFailure(method: string, path: string) {
  const index = state.failures.findIndex(
    (failure) =>
      path.includes(failure.path) &&
      (failure.method === null || failure.method === method),
  );

  if (index === -1) return;

  const failure = state.failures[index];

  state = { ...state, failures: state.failures.toSpliced(index, 1) };

  return failure;
}

let sent = 0;

/** The client's place in the mock live stream: how many events there were. */
export const livePosition = () => String(sent);

/** Sends an event to every open mock live stream. */
export function emitLive(event: MockLiveEvent) {
  sent += 1;

  for (const listener of liveListeners) listener(event);
}

export function onLive(listener: (event: MockLiveEvent) => void) {
  liveListeners.add(listener);

  return () => {
    liveListeners.delete(listener);
  };
}

const storeResets = new Set<() => void>();

/**
 * Registers how an area's in-memory records go back to their fixtures, so
 * `resetMockState` puts every area back at once.
 */
export function onMockReset(reset: () => void) {
  storeResets.add(reset);
}

/** Back to the defaults, every area's records included (tests call this after each test). */
export function resetMockState() {
  state = initialState();
  liveListeners.clear();
  resetMockPairing();

  for (const reset of storeResets) reset();
}

function restoreSaved() {
  try {
    const value: unknown = JSON.parse(
      readStored("session", storageKey) ?? "null",
    );

    if (!isRecord(value)) return;

    state = {
      ...state,
      persona: readPersona(value["persona"]) ?? state.persona,
      api: readApiMode(value["api"]) ?? state.api,
      auth: readAuthMode(value["auth"]) ?? state.auth,
    };
  } catch {
    // Nothing saved.
  }
}

/**
 * Reads the mock-only URL parameters once at start: `?as=` (persona),
 * `?api=` (API mode), `?auth=` (sign-in methods: `dev`, `pairing` or
 * `both`), `?latency=` (milliseconds, default 120) and
 * `?fail=<status>:<path>` (an injected failure; repeat it to fail the
 * request's retries too). The persona and mode last
 * for the browser tab. Returns the persona when `?as=` asked to sign in.
 */
export function applyMockParams(search: URLSearchParams) {
  restoreSaved();

  const persona = readPersona(search.get("as"));
  const api = readApiMode(search.get("api"));
  const auth = readAuthMode(search.get("auth"));
  const latency = Number(search.get("latency") ?? "120");

  state = {
    ...state,
    persona: persona ?? state.persona,
    api: api ?? state.api,
    auth: auth ?? state.auth,
    latencyMs: Number.isFinite(latency) ? Math.max(0, latency) : 120,
  };

  for (const spec of search.getAll("fail")) {
    const [status, path = "/api/"] = spec.split(":");
    const failStatus = readFailureStatus(status);

    if (failStatus !== undefined)
      failNext({ status: failStatus, path, method: null });
  }

  save();

  return persona;
}
