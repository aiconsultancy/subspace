import { Drawer } from "@/components/patterns/Drawer.tsx";
import { FormFooter } from "@/components/patterns/FormFooter.tsx";
import { useDiscardGuard } from "@/components/patterns/use-discard-guard.ts";

import { GrantFields } from "./GrantFields.tsx";
import { useGrantForm } from "./use-grant-form.ts";

import type { GrantPerson, GrantResult } from "./use-grant-form.ts";
import type { AdminInitiative, Roster } from "@/integrations/admin/types.ts";

export type { GrantPerson, GrantResult } from "./use-grant-form.ts";

export interface GrantDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** People to choose from when no person is fixed. */
  readonly people: readonly GrantPerson[];
  /** Initiatives to choose from when none is fixed, by name. */
  readonly initiatives: readonly AdminInitiative[];
  readonly fixedPerson?: GrantPerson | null;
  readonly fixedInitiative?: AdminInitiative | null;
  /** The roster the page shows for the fixed initiative; its version is used. */
  readonly roster?: Roster | null;
  readonly onGranted: (result: GrantResult) => void;
  /** The roster changed underneath, or the write was refused: read it again. */
  readonly onStale: (initiativeId: string) => void;
  readonly onCloseAutoFocus?: ((event: Event) => void) | undefined;
}

const formId = "grant-access-form";

function submitLabel(busy: boolean, confirming: boolean) {
  if (busy) return "Saving…";

  return confirming ? "Change role" : "Give access";
}

/**
 * "Give access": one person, one initiative, viewer or contributor. Opened
 * with the person fixed (from Awaiting access or "Set a role here"), the
 * initiative fixed (from "Add person") or neither (from workspace search).
 */
export function GrantDrawer({
  open,
  onOpenChange,
  people,
  initiatives,
  fixedPerson = null,
  fixedInitiative = null,
  roster = null,
  onGranted,
  onStale,
  onCloseAutoFocus,
}: GrantDrawerProps) {
  const form = useGrantForm({
    people,
    initiatives,
    fixedPerson,
    fixedInitiative,
    roster,
    onGranted,
    onStale,
  });

  const guard = useDiscardGuard({
    dirty: open && form.dirty && !form.busy,
    onClose: () => {
      onOpenChange(false);
    },
  });

  return (
    <Drawer
      open={open}
      onOpenChange={(next) => {
        if (next) onOpenChange(true);
        else guard.handleClose();
      }}
      title={
        fixedPerson === null
          ? "Give access"
          : `Give ${fixedPerson.displayName} access`
      }
      caption={fixedInitiative?.name}
      onCloseAutoFocus={onCloseAutoFocus}
      footer={
        <FormFooter
          formId={formId}
          guard={guard}
          question="Discard this access change?"
          submitLabel={submitLabel(form.busy, form.confirming)}
          submitting={form.busy}
        />
      }
    >
      <GrantFields
        formId={formId}
        form={form}
        people={fixedPerson === null ? people : null}
        initiatives={fixedInitiative === null ? initiatives : null}
      />
    </Drawer>
  );
}
