import type { ApiClient } from "@/lib/api/client.ts";

/** The lifetimes offered for an invite, in seconds (the API allows 300 to 86,400). */
export const inviteLifetimes = [900, 3600, 86_400] as const;

export type InviteLifetime = (typeof inviteLifetimes)[number];

/** Issues one of the person's own pairing invites; earlier pending ones stop working. */
export async function issueOwnInvite(
  api: ApiClient,
  expiresInSeconds: InviteLifetime,
) {
  return api.unwrap(
    api.client.POST("/api/v1/me/pairing/invites", {
      body: { expiresInSeconds },
    }),
  );
}

/** The person's paired devices, newest first, removed ones included. */
export async function fetchOwnDevices(api: ApiClient) {
  const page = await api.unwrap(api.client.GET("/api/v1/me/devices"));

  return page.items;
}

/** Revokes one of the person's devices, and what it issued. */
export async function revokeOwnDevice(api: ApiClient, credentialId: string) {
  return api.unwrap(
    api.client.DELETE("/api/v1/me/devices/{credentialId}", {
      params: { path: { credentialId } },
    }),
  );
}
