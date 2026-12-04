/** Element IDs the answer form's parts share. */

/** The id of an option's description, which also describes the notes box. */
export function optionHintId(optionId: string) {
  return `decision-option-${optionId}-hint`;
}

export const optionErrorId = "decision-options-error";
