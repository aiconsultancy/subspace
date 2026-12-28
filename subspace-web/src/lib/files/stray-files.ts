/** Chrome asks on entering too: content that loads under the pointer gets no more. */
const moments = ["dragenter", "dragover", "drop"] as const;

export function carriesFiles(dataTransfer: DataTransfer | null) {
  return dataTransfer?.types.includes("Files") === true;
}

/** Chrome lists "Files" for a picture dragged from a page too. A field takes its address. */
function isPictureForField({ dataTransfer, target }: DragEvent) {
  return (
    dataTransfer?.types.includes("text/uri-list") === true &&
    target instanceof Element &&
    target.closest(":read-write") !== null
  );
}

function refuse(event: DragEvent) {
  const { dataTransfer } = event;

  if (
    dataTransfer === null ||
    event.defaultPrevented ||
    !carriesFiles(dataTransfer) ||
    isPictureForField(event)
  )
    return;

  event.preventDefault();
  dataTransfer.dropEffect = "none";
}

/**
 * Refuses files dropped on a document where nothing takes them, until the
 * function it returns is called. The browser would open such a file, perhaps
 * in place of the app and its unsaved text.
 */
export function refuseStrayFiles(page: Document) {
  for (const moment of moments) page.addEventListener(moment, refuse);

  return () => {
    for (const moment of moments) page.removeEventListener(moment, refuse);
  };
}
