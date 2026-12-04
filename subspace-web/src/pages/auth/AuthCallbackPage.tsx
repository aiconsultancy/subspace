import { StandalonePage } from "@/pages/shell/StandalonePage.tsx";

/** Shown while the identity provider's answer is checked. */
export function AuthCallbackPage() {
  return (
    <StandalonePage>
      <output className="block text-muted-foreground">Signing you in…</output>
    </StandalonePage>
  );
}
