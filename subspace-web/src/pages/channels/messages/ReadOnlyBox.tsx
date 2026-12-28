import { Icon } from "@/components/patterns/Icon.tsx";

/** In place of the message box, for a person who can only read. */
export function ReadOnlyBox() {
  return (
    <p className="flex gap-2.5 rounded-lg border border-line px-3 py-2.5 text-muted-foreground">
      <Icon name="lock" className="mt-0.5 shrink-0" />
      You can read this channel. Only its admirals and fleet admins can send
      messages.
    </p>
  );
}
