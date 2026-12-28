const modal =
  'dialog[open], [role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]';

/** True while a dialog has the page to itself. */
export function modalOpen() {
  return document.querySelector(modal) !== null;
}
