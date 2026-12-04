/**
 * Where a paired browser keeps its key: one small, versioned IndexedDB
 * database. The key pair is stored as WebCrypto `CryptoKey` objects, whose
 * private half cannot be exported, so it never exists anywhere as bytes the
 * page could read. Nothing else holds the key. Clearing the site's storage
 * forgets it, and the browser must be paired again.
 *
 * - `paired`: the device this browser signs in with.
 * - `pending:<fingerprint>`: a key whose redemption was sent but not
 *   confirmed. The API's contract says to keep it until the outcome is
 *   known, since the redemption may have registered it.
 *
 * The invite itself is never stored: a pending record keeps its SHA-256, so
 * that the same invite typed again can be retried with the same key.
 */
import { isRecord } from "@/lib/is-record.ts";

import { readDeviceTokenProfile } from "./device-token.ts";
import { isKeyAlgorithm } from "./keys.ts";
import { PairingRefusedError } from "./refusals.ts";

import type { DeviceTokenProfile } from "./device-token.ts";
import type { Awaitable } from "@/lib/auth/adapter.ts";
import type { KeyAlgorithm } from "./keys.ts";

/** The record layout; a record of another version is ignored. */
export const recordVersion = 1;

/** What a key and its certificate are, paired or not yet. */
export interface DeviceCredential {
  readonly version: typeof recordVersion;
  readonly keyPair: CryptoKeyPair;
  readonly algorithm: KeyAlgorithm;
  /** The PEM certificate exactly as it was sent. */
  readonly certificate: string;
  readonly fingerprint: string;
  readonly label: string | null;
  /** The probe's token profile when the key was paired, audience included. */
  readonly profile: DeviceTokenProfile;
}

/** The person the device signs in as, for the account menu. */
export interface PairedAccount {
  readonly name: string | null;
  readonly username: string | null;
}

export interface PairedDevice extends DeviceCredential {
  readonly kind: "paired";
  /** Null when the pairing was confirmed through `/me` after a lost answer. */
  readonly credentialId: string | null;
  readonly memberId: string;
  readonly organisationId: string | null;
  readonly account: PairedAccount;
  readonly pairedAt: string;
}

export interface PendingDevice extends DeviceCredential {
  readonly kind: "pending";
  /** SHA-256 of the invite it was sent with, never the invite. */
  readonly inviteHash: string;
  readonly createdAt: string;
}

/** Answers now (in memory) or later (IndexedDB); callers await either. */
export interface PairingStore {
  readonly readPaired: () => Awaitable<PairedDevice | null>;
  /**
   * Saves the paired device and drops the pending key it was confirmed
   * from (the same fingerprint). Other pending keys stay: each waits for
   * its own invite.
   */
  readonly writePaired: (device: PairedDevice) => Awaitable<void>;
  readonly listPending: () => Awaitable<PendingDevice[]>;
  readonly writePending: (device: PendingDevice) => Awaitable<void>;
  readonly removePending: (fingerprint: string) => Awaitable<void>;
  /**
   * Forgets the paired device if it is still the one with `fingerprint`.
   * Another tab may have paired this browser again meanwhile; that key, and
   * every pending key, stays.
   */
  readonly removePaired: (fingerprint: string) => Awaitable<void>;
}

const pairedKey = "paired";
const pendingPrefix = "pending:";

function isKeyPair(value: unknown): value is CryptoKeyPair {
  return (
    isRecord(value) &&
    value["privateKey"] instanceof CryptoKey &&
    value["publicKey"] instanceof CryptoKey
  );
}

function text(value: unknown) {
  return typeof value === "string" ? value : null;
}

function readCredential(value: Record<string, unknown>) {
  const { version, keyPair, algorithm, certificate, fingerprint, label } =
    value;

  const profile = readDeviceTokenProfile(value["profile"]);

  if (
    version !== recordVersion ||
    !isKeyPair(keyPair) ||
    !isKeyAlgorithm(algorithm) ||
    typeof certificate !== "string" ||
    typeof fingerprint !== "string" ||
    !/^[0-9a-f]{64}$/u.test(fingerprint) ||
    profile === undefined
  )
    return;

  return {
    version,
    keyPair,
    algorithm,
    certificate,
    fingerprint,
    label: text(label),
    profile,
  } satisfies DeviceCredential;
}

/** Reads a stored paired device; undefined for anything else. */
export function readPairedDevice(value: unknown): PairedDevice | undefined {
  if (!isRecord(value) || value["kind"] !== "paired") return;

  const credential = readCredential(value);
  const { memberId, pairedAt, account } = value;

  if (
    !credential ||
    typeof memberId !== "string" ||
    typeof pairedAt !== "string"
  )
    return;

  return {
    ...credential,
    kind: "paired",
    credentialId: text(value["credentialId"]),
    memberId,
    organisationId: text(value["organisationId"]),
    account: isRecord(account)
      ? { name: text(account["name"]), username: text(account["username"]) }
      : { name: null, username: null },
    pairedAt,
  };
}

/** Reads a stored pending key; undefined for anything else. */
export function readPendingDevice(value: unknown): PendingDevice | undefined {
  if (!isRecord(value) || value["kind"] !== "pending") return;

  const credential = readCredential(value);
  const { inviteHash, createdAt } = value;

  if (
    !credential ||
    typeof inviteHash !== "string" ||
    typeof createdAt !== "string"
  )
    return;

  return { ...credential, kind: "pending", inviteHash, createdAt };
}

function pendingKey(fingerprint: string) {
  return `${pendingPrefix}${fingerprint}`;
}

/** A store in memory, for tests: it lasts as long as the object. */
export function memoryPairingStore(): PairingStore {
  let paired: PairedDevice | null = null;
  const pending = new Map<string, PendingDevice>();

  return {
    readPaired: () => paired,
    writePaired: (device) => {
      paired = device;
      pending.delete(device.fingerprint);
    },
    listPending: () => [...pending.values()],
    writePending: (device) => {
      pending.set(device.fingerprint, device);
    },
    removePending: (fingerprint) => {
      pending.delete(fingerprint);
    },
    removePaired: (fingerprint) => {
      if (paired?.fingerprint === fingerprint) paired = null;
    },
  };
}

/** The browser's IndexedDB, or undefined where there is none (old test DOMs). */
function browserIndexedDb() {
  const scope: { readonly indexedDB?: IDBFactory } = globalThis;

  return scope.indexedDB;
}

/** Every pending key, by key name. */
function pendingRange() {
  return IDBKeyRange.bound(pendingPrefix, `${pendingPrefix}\uFFFF`);
}

const databaseName = "subspace-pairing";
const databaseVersion = 1;
const storeName = "devices";

async function settle<T>(request: IDBRequest<T>) {
  const { promise, resolve, reject } = Promise.withResolvers<T>();

  request.addEventListener("success", () => {
    resolve(request.result);
  });
  request.addEventListener("error", () => {
    reject(request.error ?? new Error("An IndexedDB request failed."));
  });

  return promise;
}

async function complete(transaction: IDBTransaction) {
  const { promise, resolve, reject } = Promise.withResolvers<undefined>();

  transaction.addEventListener("complete", () => {
    resolve(undefined);
  });
  transaction.addEventListener("abort", () => {
    reject(transaction.error ?? new Error("An IndexedDB write was aborted."));
  });
  transaction.addEventListener("error", () => {
    reject(transaction.error ?? new Error("An IndexedDB write failed."));
  });

  return promise;
}

/**
 * The browser's store. Opening it fails with the `storageUnavailable`
 * refusal when the browser offers no IndexedDB or refuses to open it (some
 * private windows): a key that cannot be kept must not be paired.
 */
export function indexedDbPairingStore(
  factory: IDBFactory | undefined = browserIndexedDb(),
): PairingStore {
  let opening: Promise<IDBDatabase> | null = null;

  async function open() {
    if (!factory) throw new PairingRefusedError("storageUnavailable");

    const request = factory.open(databaseName, databaseVersion);

    request.addEventListener("upgradeneeded", () => {
      if (!request.result.objectStoreNames.contains(storeName))
        request.result.createObjectStore(storeName);
    });

    try {
      return await settle(request);
    } catch {
      throw new PairingRefusedError("storageUnavailable");
    }
  }

  async function database() {
    opening ??= open();

    try {
      return await opening;
    } catch (error) {
      opening = null;

      throw error;
    }
  }

  async function read<T>(run: (store: IDBObjectStore) => IDBRequest<T>) {
    const db = await database();

    return settle(
      run(db.transaction(storeName, "readonly").objectStore(storeName)),
    );
  }

  async function write(run: (store: IDBObjectStore) => void) {
    const db = await database();
    const transaction = db.transaction(storeName, "readwrite");

    run(transaction.objectStore(storeName));
    await complete(transaction);
  }

  return {
    readPaired: async () =>
      readPairedDevice(await read((store) => store.get(pairedKey))) ?? null,
    writePaired: async (device) => {
      await write((store) => {
        store.delete(pendingKey(device.fingerprint));
        store.put(device, pairedKey);
      });
    },
    listPending: async () => {
      const values = await read((store) => store.getAll(pendingRange()));

      return values.flatMap((value: unknown) => {
        const device = readPendingDevice(value);

        return device ? [device] : [];
      });
    },
    writePending: async (device) => {
      await write((store) => {
        store.put(device, pendingKey(device.fingerprint));
      });
    },
    removePending: async (fingerprint) => {
      await write((store) => {
        store.delete(pendingKey(fingerprint));
      });
    },
    removePaired: async (fingerprint) => {
      // Read and delete in one transaction, so a key saved meanwhile stays.
      await write((store) => {
        const current = store.get(pairedKey);

        current.addEventListener("success", () => {
          if (readPairedDevice(current.result)?.fingerprint === fingerprint)
            store.delete(pairedKey);
        });
      });
    },
  };
}
