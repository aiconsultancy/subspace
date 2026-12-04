import { Callout } from "@/components/patterns/Callout.tsx";

/**
 * The note on both administration pages: who may sign in, and who is an
 * administrator, is not decided here.
 */
export function AdminNote() {
  return (
    <Callout tone="info">
      Who can sign in, and who is a Subspace administrator, is managed outside
      this app: by your sign-in provider or in Subspace’s set-up. Administrators
      see every initiative.
    </Callout>
  );
}
