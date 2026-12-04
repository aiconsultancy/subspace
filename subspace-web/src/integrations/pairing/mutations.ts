import { useMutation, useQueryClient } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { noteInviteIssued } from "@/lib/pairing/issued-invites.ts";

import { issueOwnInvite, revokeOwnDevice } from "./api.ts";
import { pairingKeys } from "./keys.ts";

import type { InviteLifetime } from "./api.ts";

/**
 * Issues an invite. Its result is the invite itself, so the mutation keeps
 * nothing once the drawer lets go of it (`gcTime: 0`).
 */
export function useIssueInvite() {
  const { api } = useServices();

  return useMutation({
    mutationFn: async (lifetime: InviteLifetime) =>
      issueOwnInvite(api, lifetime),
    gcTime: 0,
    onSuccess: (issued) => {
      noteInviteIssued(issued.expiresAt);
    },
  });
}

/** Revokes one of the person's devices, then reloads the list. */
export function useRevokeDevice() {
  const { api } = useServices();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (credentialId: string) =>
      revokeOwnDevice(api, credentialId),
    onSettled: async () =>
      queryClient.invalidateQueries({ queryKey: pairingKeys.devices }),
  });
}
