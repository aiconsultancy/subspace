import { Command, Ipc, MenuItem, Plugin, Server, type ServerEntry } from "@opencode/plugin/gui";
import { Schema } from "effect";
import { PairedFleet, pairingLink, redeemFleet, validateFleet } from "./pairing";

const StoredFleet = Schema.Struct({ ...PairedFleet.fields, key: Schema.String });
const Fleets = Schema.Array(StoredFleet);
type Fleet = typeof StoredFleet.Type;
const Officers = Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String }));
const Inventory = Schema.Struct({ sealed: Schema.String, officers: Officers });

const officerId = (fleet: Fleet, officer: string) => `${fleet.key}:${officer}`;

// OpenCode only lets a plugin provide IPC under its installed identity.
const fleetPairing = (id: string) => Ipc.define({
  id,
  state: Schema.Struct({ officers: Officers, fleets: Schema.NullOr(Fleets) }),
  methods: {
    pair: { input: Schema.String, output: Schema.Int },
    forget: { input: Schema.String },
    unlock: { output: Schema.Boolean },
  },
});

export default Plugin.define({
  os: ["macos", "windows", "linux"],
  async main(ctx) {
    const { safeStorage } = await import("electron");
    const saved = ctx.storage.store("paired-fleets", {
      schema: Inventory, initial: { sealed: "", officers: [] },
    });
    const hasKeyring = () => safeStorage.isEncryptionAvailable()
      && (process.platform !== "linux" || safeStorage.getSelectedStorageBackend() !== "basic_text");
    let fleets: readonly Fleet[] | undefined;

    function load(): readonly Fleet[] | undefined {
      if (fleets) return fleets;
      if (!saved.value.sealed) return (fleets = []);
      if (!hasKeyring()) return undefined;
      try {
        const decoded = Schema.decodeUnknownSync(Fleets)(JSON.parse(
          safeStorage.decryptString(Buffer.from(saved.value.sealed, "base64")),
        ));
        fleets = decoded.filter((fleet) => validateFleet(fleet) !== undefined);
      } catch {
        return undefined;
      }
      return fleets;
    }

    function unlockedFleets(): readonly Fleet[] {
      const current = hasKeyring() ? load() : undefined;
      if (!current) throw new Error("Unlock your system credential store to manage saved fleets.");
      return current;
    }

    function save(next: readonly Fleet[]) {
      if (!hasKeyring()) throw new Error("Unlock your system credential store to save the pairing.");
      saved.set({
        sealed: safeStorage.encryptString(JSON.stringify(next)).toString("base64"),
        officers: next.flatMap((fleet) => fleet.servers.map((officer) => ({
          id: officerId(fleet, officer.id), name: officer.name,
        }))),
      });
      fleets = next;
      provider.changed();
    }

    const provider = ctx.provide(fleetPairing(ctx.id), {
      state: () => ({ officers: saved.value.officers, fleets: load() ?? null }),
      pair: async (link) => {
        unlockedFleets();
        const paired = await redeemFleet(link);
        save([...unlockedFleets().filter((fleet) => fleet.key !== paired.key), paired]);
        return paired.servers.length;
      },
      forget: (key) => save(unlockedFleets().filter((fleet) => fleet.key !== key)),
      unlock: () => {
        if (!load()) return false;
        provider.changed();
        return true;
      },
    });
  },
  setup(ctx) {
    if (ctx.app.platform !== "desktop") return;
    const ipc = ctx.use(fleetPairing(ctx.id));
    const client = () => {
      const current = ipc();
      return current.status === "active" ? current.value : undefined;
    };

    const add = async () => {
      const link = await ctx.dialogs.prompt({
        title: "Pair a Subspace fleet",
        description: "Paste the fleet pairing link from OpenCode in Subspace.",
        placeholder: "Fleet pairing link",
        secret: true,
        submit: "Continue",
      });
      if (link === undefined) return;
      const parsed = pairingLink(link);
      const api = client();
      if (!parsed || !api) {
        ctx.toast.show({ variant: "error", title: "Could not pair fleet",
          description: !parsed ? "Copy a fleet pairing link in OpenCode in Subspace." : "The pairing extension is unavailable." });
        return;
      }
      if (!await ctx.dialogs.confirm({
        title: "Connect to this fleet?",
        description: `OpenCode will add the ships offered by ${parsed.origin}, including access to their crew sessions.`,
        confirm: "Pair fleet",
      })) return;
      try {
        const count = await api.pair(link);
        ctx.toast.show({ variant: "success", title: count === 1 ? "One ship paired" : `${count} ships paired` });
      } catch (error) {
        ctx.toast.show({ variant: "error", title: "Could not pair fleet",
          description: error instanceof Error ? error.message : undefined });
      }
    };

    ctx.add(Server, () => {
      const api = client();
      const state = api?.state();
      if (!state?.fleets) return {
        ready: state !== undefined || ipc().status === "inactive",
        entries: (state?.officers ?? []).map((officer): ServerEntry => ({
          ...officer,
          label: "Subspace",
          state: "auth",
          connect: async () => {
            if (await api?.unlock()) return true;
            ctx.toast.show({ variant: "error", title: "Could not unlock fleet connections",
              description: "Unlock your system credential store and try again." });
            return false;
          },
        })),
      };
      return {
        ready: true,
        entries: state.fleets.flatMap((fleet): ServerEntry[] =>
          fleet.servers.map((officer) => ({
            id: officerId(fleet, officer.id),
            name: officer.name,
            label: officer.crew?.length ? `${officer.crew.length} crew` : "Subspace",
            state: "ready",
            http: { url: officer.origin, password: officer.password },
            remove: async () => {
              if (await ctx.dialogs.confirm({
                title: "Remove this fleet from OpenCode?",
                description: "This removes every ship added by this pairing on this device.",
                confirm: "Remove fleet",
              })) await api?.forget(fleet.key);
            },
          })),
        ),
      };
    });
    ctx.add(Command, { id: "pair", title: "Pair a Subspace fleet…", run: add });
    ctx.add(MenuItem, { menu: "server.add", id: "pair", title: "Pair a Subspace fleet…", run: add });
  },
});
