/**
 * Makes a switch for whether the browser asks before the tab is closed. Each
 * switch has a listener of its own, so that turning one off leaves the others.
 */
export function createUnloadWarning() {
  const listener = {
    handleEvent: (event: Event) => {
      event.preventDefault();
    },
  };

  return (on: boolean) => {
    if (on) globalThis.addEventListener("beforeunload", listener);
    else globalThis.removeEventListener("beforeunload", listener);
  };
}
