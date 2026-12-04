/** Pairing types, picked from the generated API schema. */
import type { components } from "@/lib/api/generated/schema.d.ts";

/** One of a person's paired devices, `GET /api/v1/me/devices`. */
export type Device = components["schemas"]["Device"];

/** `POST /api/v1/me/pairing/invites`: shown once, never cached. */
export type IssuedInvite = components["schemas"]["PairingInviteIssued"];
