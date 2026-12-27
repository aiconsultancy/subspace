import { LiveStatusRow } from "./LiveStatusRow.tsx";
import { ThemeSwitch } from "./ThemeSwitch.tsx";

/** The account menu's live status and dark mode switch. */
export function AccountStatus() {
  return (
    <div className="flex flex-col gap-0.5 border-y border-line py-2">
      <LiveStatusRow />
      <ThemeSwitch />
    </div>
  );
}
