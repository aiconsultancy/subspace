export const channelBackId = "channel-back";
export const commsLinkId = "channels-comms";
export const detailsCloseId = "channel-details-close";
export const detailsToggleId = "channel-details-toggle";

/** When the list divider goes away, put focus in the pane that is visible. */
export function retainListDividerFocus(element: HTMLDivElement | null) {
  if (!element) return;

  return () => {
    if (!element.contains(document.activeElement)) return;

    for (const id of [
      detailsCloseId,
      detailsToggleId,
      channelBackId,
      commsLinkId,
    ]) {
      const control = document.querySelector<HTMLElement>(`#${id}`);
      control?.focus({ preventScroll: true });

      if (control === document.activeElement) return;
    }
  };
}
