import { Dialog } from "radix-ui";
import { useState } from "react";

import { describedBy, invalidWith } from "@/components/patterns/field-aria.ts";
import { FormField } from "@/components/patterns/FormField.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Input } from "@/components/ui/input.tsx";

import { changeLink, linkAddress } from "./links.ts";

import type { LinkTarget } from "./links.ts";

interface Props {
  readonly target: LinkTarget;
  readonly close: () => void;
}

export function LinkDialog({ target, close }: Props) {
  const [value, setValue] = useState(
    String(target.previous?.attrs["href"] ?? ""),
  );

  const [invalid, setInvalid] = useState(false);

  const error = invalid ? "Enter a valid link address." : null;

  function apply(href: string | null) {
    changeLink(target, href);
    close();
  }

  return (
    <Dialog.Root open onOpenChange={close}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-overlay" />
        <Dialog.Content
          className="fixed inset-x-0 top-[62px] z-50 mx-auto flex w-[min(360px,100vw-32px)] flex-col gap-3 rounded-lg border border-line bg-background p-6 shadow-lg"
          onCloseAutoFocus={(event) => {
            event.preventDefault();

            if (!target.view.isDestroyed) target.view.focus();
          }}
        >
          <Dialog.Title className="text-heading font-semibold text-strong">
            {target.previous ? "Edit link" : "Add link"}
          </Dialog.Title>
          <Dialog.Description className="text-sm text-muted-foreground">
            {target.valid
              ? "Use a web address, mailto: address, app path or #heading."
              : "Choose text in one paragraph or place the cursor outside a code block."}
          </Dialog.Description>
          {target.valid ? (
            <form
              className="flex flex-col gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                const href = linkAddress(value);

                if (href) apply(href);
                else setInvalid(true);
              }}
            >
              <FormField id="link-address" label="Link address" error={error}>
                <Input
                  id="link-address"
                  value={value}
                  aria-invalid={invalidWith(error)}
                  aria-describedby={describedBy(error && "link-address-error")}
                  onChange={(event) => {
                    setValue(event.target.value);
                    setInvalid(false);
                  }}
                />
              </FormField>
              <div className="flex flex-wrap justify-end gap-2">
                {target.previous ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      apply(null);
                    }}
                  >
                    Remove link
                  </Button>
                ) : null}
                <Button type="button" variant="ghost" size="sm" onClick={close}>
                  Cancel
                </Button>
                <Button type="submit" size="sm">
                  Apply link
                </Button>
              </div>
            </form>
          ) : (
            <Button type="button" variant="outline" onClick={close}>
              Close
            </Button>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
