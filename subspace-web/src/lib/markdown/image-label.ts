/** What an image that the text does not show reads as. */
export function imageLabel(alt: string): string {
  return `[Image: ${alt.trim() === "" ? "Image" : alt}]`;
}
