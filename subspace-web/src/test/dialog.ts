/**
 * The jsdom environment has no `<dialog>` behaviour. These stand-ins open and close the
 * element the way a browser does, so components can use the native element.
 */
export function installDialogPolyfill() {
  const prototype = HTMLDialogElement.prototype;

  if ("showModal" in prototype) return;

  Object.defineProperties(prototype, {
    show: {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.setAttribute("open", "");
      },
    },
    showModal: {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.setAttribute("open", "");
      },
    },
    close: {
      configurable: true,
      value(this: HTMLDialogElement, returnValue?: string) {
        if (!this.hasAttribute("open")) return;

        if (returnValue !== undefined) this.returnValue = returnValue;
        this.removeAttribute("open");
        this.dispatchEvent(new Event("close"));
      },
    },
  });
}
