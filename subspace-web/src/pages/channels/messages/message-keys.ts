import type { KeyboardEvent } from "react";

const steps: ReadonlyMap<string, number> = new Map([
  ["ArrowDown", 1],
  ["ArrowUp", -1],
]);

/** The arrow keys go from one message to the next, once one has the focus. */
export function moveBetweenMessages(event: KeyboardEvent<HTMLElement>) {
  const { currentTarget, target, key, altKey, ctrlKey, metaKey } = event;
  const step = steps.get(key);
  const messages = [...currentTarget.querySelectorAll("article")];
  const at = target instanceof HTMLElement ? messages.indexOf(target) : -1;

  if (step === undefined || at === -1 || altKey || ctrlKey || metaKey) return;

  event.preventDefault();
  messages[at + step]?.focus();
}
