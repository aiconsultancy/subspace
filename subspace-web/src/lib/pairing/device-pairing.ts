/**
 * Pairing this browser, and signing in with it afterwards: the API's
 * "Workstation pairing" contract from the client's side.
 *
 * - Pairing makes a non-extractable key and a self-signed certificate,
 *   keeps them as a pending key, and redeems the invite. A clear refusal
 *   drops the key. When the outcome is unknown (no answer, a server error)
 *   the key stays, and a freshly signed `GET /me` decides: 200 means the
 *   redemption committed. The same invite typed again checks that key
 *   first and retries with the same key and certificate, as the contract
 *   asks, and a pending key is dropped only once the API has refused that
 *   invite as unusable and a fresh `/me` still answers 401.
 * - A pending key is only ever confirmed for the invite it was sent with
 *   (matched by the invite's SHA-256). In a shared browser another
 *   person's unconfirmed key is never adopted: not on start-up, and not
 *   when someone pairs with a different invite.
 * - Every request gets its own freshly signed token: the API accepts each
 *   `jti` once. Tokens are dated by the API's clock, read from the probe's
 *   `Date` header, and use the probe's audience.
 */
import { revokeOwnDevice } from "@/integrations/pairing/api.ts";

import { createCertificate } from "./certificate.ts";
import { probePairing, redeemInvite } from "./client.ts";
import { signDeviceToken, tokenLifetimeSeconds } from "./device-token.ts";
import { sha256Hex } from "./encoding.ts";
import { generateDeviceKey } from "./keys.ts";
import { PairingRefusedError } from "./refusals.ts";
import { inviteStillPending } from "./issued-invites.ts";
import { accountOf, devicesOf, signedApi, signerOf } from "./signed-api.ts";

import type { DevicePaired, PairingHttp, Probe } from "./client.ts";
import type { DeviceTokenProfile } from "./device-token.ts";
import type {
  DeviceCredential,
  PairedDevice,
  PairingStore,
  PendingDevice,
} from "./store.ts";

export interface DevicePairingOptions {
  readonly store: PairingStore;
  readonly http: PairingHttp;
}

export interface PairRequest {
  /** An invite already checked with `readInvite`. */
  readonly invite: string;
  /** A label already normalised, or null. */
  readonly label: string | null;
}

/** How long sign-out waits for the API before it forgets the key anyway. */
const revokeTimeoutMs = 4000;
const secondMs = 1000;
const certificateBackdateMs = 5 * 60 * secondMs;
const certificateYears = 10;

type Confirmation = PairedDevice | "unauthorised" | "unknown";

/**
 * A second look after the API refused this key's token:
 * - `valid`: a freshly signed `/me` works; the refusal has passed;
 * - `revoked`: `/me` is refused too: the device was removed, or its person
 *   can no longer sign in;
 * - `changed`: the API no longer pairs, or expects tokens for another
 *   audience;
 * - `unknown`: no answer either way.
 */
export type Recheck = "changed" | "revoked" | "unknown" | "valid";

/** The probe's token profile; the probe has already refused when pairing is off. */
function profileOf(probe: Probe) {
  const profile = probe.capabilities.deviceToken;

  if (!profile) throw new PairingRefusedError("unavailable");

  return profile;
}

/** The fields a device shares with the pending key it came from. */
function credentialOf(pending: PendingDevice): DeviceCredential {
  return {
    version: pending.version,
    keyPair: pending.keyPair,
    algorithm: pending.algorithm,
    certificate: pending.certificate,
    fingerprint: pending.fingerprint,
    label: pending.label,
    profile: pending.profile,
  };
}

export class DevicePairing {
  private readonly store: PairingStore;
  private readonly http: PairingHttp;
  private device: PairedDevice | null = null;
  private probe: Promise<Probe> | null = null;

  public constructor({ store, http }: DevicePairingOptions) {
    this.store = store;
    this.http = http;
  }

  /** The device this browser signs in with, if it is paired. */
  public current() {
    return this.device;
  }

  /**
   * Reads the paired device from storage; null when this browser is not
   * paired. A pending key is left for its own invite to confirm.
   */
  public async restore() {
    this.device = await this.store.readPaired();

    return this.device;
  }

  /**
   * Pairs this browser with an invite. Resolves with the paired device or
   * rejects with a `PairingRefusedError` that says why not.
   */
  public async pair({ invite, label }: PairRequest) {
    this.probe = null;

    const probe = await this.currentProbe();
    const inviteHash = await sha256Hex(new TextEncoder().encode(invite));
    const pending = await this.store.listPending();
    const earlier = pending.find((item) => item.inviteHash === inviteHash);

    if (!earlier) return this.redeemNew({ invite, label }, inviteHash, probe);

    // This invite was sent before with this key: it may already be paired.
    const confirmed = await this.confirm(earlier, probe);

    return typeof confirmed === "object"
      ? confirmed
      : this.retry(earlier, invite, probe);
  }

  /**
   * A fresh device token for one request. Rejects with the `unavailable`
   * refusal when the API no longer pairs, and with a plain error when this
   * browser is not paired.
   */
  public async token() {
    const { device } = this;

    if (!device) throw new Error("This browser is not paired.");

    let probe: Probe | null = null;

    try {
      probe = await this.currentProbe();
    } catch (error) {
      if (
        error instanceof PairingRefusedError &&
        error.reason === "unavailable"
      )
        throw error;
      // Unreachable for now: sign with what was stored; the request will tell.
    }

    const profile = probe?.capabilities.deviceToken ?? device.profile;

    if (profile.audience !== device.profile.audience)
      await this.keepProfile(profile);

    return this.sign(device, profile, probe?.clockOffsetSeconds ?? 0);
  }

  /**
   * Checks the key again after the API refused one of its tokens: probes
   * afresh (the cached probe may be stale) and asks a freshly signed `/me`.
   */
  public async recheck(): Promise<Recheck> {
    const { device } = this;

    if (!device) return "unknown";

    this.probe = null;

    let probe: Probe;

    try {
      probe = await this.currentProbe();
    } catch (error) {
      return error instanceof PairingRefusedError &&
        error.reason === "unavailable"
        ? "changed"
        : "unknown";
    }

    const profile = probe.capabilities.deviceToken;

    if (!profile || profile.audience !== device.profile.audience)
      return "changed";

    const me = await signerOf(
      this.signedApi(device, profile, probe.clockOffsetSeconds),
    );

    if (me === "unauthorised") return "revoked";

    return me === "unknown" ? "unknown" : "valid";
  }

  /**
   * Whether storage still holds the key this page signs with. False once
   * another tab signed out (and forgot it) or paired another key.
   */
  public async stillStored() {
    const { device } = this;

    if (!device) return false;

    const stored = await this.store.readPaired();

    return stored?.fingerprint === device.fingerprint;
  }

  /**
   * Forgets this page's key, here only: in memory, and in storage while it
   * is still the stored one. A key another tab saved meanwhile, and pending
   * keys, stay.
   */
  public async forget() {
    const { device } = this;

    this.device = null;
    this.probe = null;

    if (device) await this.store.removePaired(device.fingerprint);
  }

  /**
   * Signs out: revokes this browser's device at the API when nothing else
   * depends on it (best effort, within a few seconds), then forgets the
   * key whatever happened. Only this key: another tab may have paired the
   * browser again while the API answered.
   */
  public async signOut() {
    const { device } = this;

    this.device = null;

    if (device) {
      try {
        await this.revoke(device, AbortSignal.timeout(revokeTimeoutMs));
      } catch {
        // Best effort: the key is forgotten below either way.
      }
    }

    this.probe = null;

    if (!device) return;

    try {
      await this.store.removePaired(device.fingerprint);
    } catch {
      // Storage went away; nothing is left to forget.
    }
  }

  /**
   * Revoking a device also revokes what it issued: its pending invites and
   * the devices paired with them, the person's or, for an administrator,
   * other people's. So the device is revoked only when it issued nothing
   * that may still be in use: not for an administrator, not when one of the
   * person's devices was paired with its invite, and not while an invite
   * issued here may still be pending. Otherwise the key is just forgotten,
   * and the device stays in the person's list, where it can be removed.
   */
  private async revoke(device: PairedDevice, signal: AbortSignal) {
    if (inviteStillPending(this.http.now())) return;

    const probe = await this.currentProbe();

    const api = this.signedApi(
      device,
      probe.capabilities.deviceToken ?? device.profile,
      probe.clockOffsetSeconds,
      signal,
    );

    const me = await signerOf(api);

    if (typeof me === "string" || me.isAdmin) return;

    const devices = await devicesOf(api);
    const current = devices?.find((item) => item.current);

    if (!devices || !current) return;

    const issued = devices.some(
      (item) =>
        item.invitedByDeviceId === current.id && item.revokedAt === null,
    );

    if (!issued) await revokeOwnDevice(api, current.id);
  }

  /**
   * The typed API client, signing a fresh device token with `credential`
   * for every request; `signal` aborts them all.
   */
  private signedApi(
    credential: DeviceCredential,
    profile: DeviceTokenProfile,
    offsetSeconds: number,
    signal?: AbortSignal,
  ) {
    return signedApi(
      async () => this.sign(credential, profile, offsetSeconds),
      this.http,
      signal,
    );
  }

  private async currentProbe() {
    this.probe ??= probePairing(this.http);

    try {
      return await this.probe;
    } catch (error) {
      this.probe = null;

      throw error;
    }
  }

  private async keepProfile(profile: DeviceTokenProfile) {
    if (!this.device) return;

    this.device = { ...this.device, profile };

    try {
      await this.store.writePaired(this.device);
    } catch {
      // Kept in memory for this page.
    }
  }

  private async sign(
    credential: DeviceCredential,
    profile: DeviceTokenProfile,
    offsetSeconds: number,
  ) {
    return signDeviceToken({
      privateKey: credential.keyPair.privateKey,
      algorithm: credential.algorithm,
      fingerprint: credential.fingerprint,
      profile,
      issuedAt: Math.floor(this.http.now() / secondMs) + offsetSeconds,
      lifetimeSeconds: tokenLifetimeSeconds(profile),
    });
  }

  private async redeemNew(
    { invite, label }: PairRequest,
    inviteHash: string,
    probe: Probe,
  ) {
    const profile = profileOf(probe);
    const key = await generateDeviceKey(profile.algorithms);

    if (!key) throw new PairingRefusedError("unsupportedBrowser");

    const now = this.http.now() + probe.clockOffsetSeconds * secondMs;
    const notAfter = new Date(now);

    notAfter.setUTCFullYear(notAfter.getUTCFullYear() + certificateYears);

    const certificate = await createCertificate(key, {
      notBefore: new Date(now - certificateBackdateMs),
      notAfter,
    });

    const pending: PendingDevice = {
      version: 1,
      kind: "pending",
      keyPair: key.keyPair,
      algorithm: key.algorithm,
      certificate: certificate.pem,
      fingerprint: certificate.fingerprint,
      label,
      profile,
      inviteHash,
      createdAt: new Date(this.http.now()).toISOString(),
    };

    // Kept before it is sent: if the answer is lost, the key may be registered.
    await this.store.writePending(pending);

    const outcome = await redeemInvite(
      this.http,
      probe.capabilities.redeemPath,
      { invite, certificate: pending.certificate, label },
    );

    switch (outcome.kind) {
      case "paired": {
        return this.complete(pending, outcome.paired, probe);
      }

      case "refused": {
        await this.store.removePending(pending.fingerprint);

        throw new PairingRefusedError(outcome.reason);
      }

      case "unknown": {
        const confirmed = await this.confirm(pending, probe);

        if (typeof confirmed === "object") return confirmed;

        throw new PairingRefusedError("unconfirmed");
      }
    }
  }

  /** The same invite again, with the key and certificate it was sent with. */
  private async retry(pending: PendingDevice, invite: string, probe: Probe) {
    const outcome = await redeemInvite(
      this.http,
      probe.capabilities.redeemPath,
      { invite, certificate: pending.certificate, label: pending.label },
    );

    if (outcome.kind === "paired")
      return this.complete(pending, outcome.paired, probe);

    // A retry of a redemption that committed is refused: ask `/me`.
    const confirmed = await this.confirm(pending, probe);

    if (typeof confirmed === "object") return confirmed;

    if (outcome.kind === "refused" && confirmed === "unauthorised") {
      await this.store.removePending(pending.fingerprint);

      throw new PairingRefusedError(outcome.reason);
    }

    throw new PairingRefusedError("unconfirmed");
  }

  /** A signed `/me` with a pending key: 200 means it is paired. */
  private async confirm(
    pending: PendingDevice,
    probe: Probe,
  ): Promise<Confirmation> {
    const profile = profileOf(probe);
    const api = this.signedApi(pending, profile, probe.clockOffsetSeconds);
    const me = await signerOf(api);

    if (typeof me === "string") return me;

    const devices = await devicesOf(api);

    return this.save({
      ...credentialOf(pending),
      profile,
      kind: "paired",
      credentialId: devices?.find((item) => item.current)?.id ?? null,
      memberId: me.userId,
      organisationId: null,
      account: accountOf(me),
      pairedAt: new Date(this.http.now()).toISOString(),
    });
  }

  /** A 201: the device is paired. `/me` fills in who it signs in as. */
  private async complete(
    pending: PendingDevice,
    paired: DevicePaired,
    probe: Probe,
  ) {
    const profile = profileOf(probe);

    if (paired.fingerprint.toLowerCase() !== pending.fingerprint)
      throw new PairingRefusedError("unconfirmed");

    const me = await signerOf(
      this.signedApi(pending, profile, probe.clockOffsetSeconds),
    );

    return this.save({
      ...credentialOf(pending),
      profile,
      kind: "paired",
      credentialId: paired.credentialId,
      memberId: paired.memberId,
      organisationId: paired.organisationId,
      account:
        typeof me === "string" ? { name: null, username: null } : accountOf(me),
      pairedAt: new Date(this.http.now()).toISOString(),
    });
  }

  private async save(device: PairedDevice) {
    await this.store.writePaired(device);
    this.device = device;

    return device;
  }
}
