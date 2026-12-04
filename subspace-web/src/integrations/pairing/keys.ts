/** Query keys for pairing. Issued invites are never cached. */
export const pairingKeys = {
  all: ["pairing"] as const,
  devices: ["pairing", "devices"] as const,
};
