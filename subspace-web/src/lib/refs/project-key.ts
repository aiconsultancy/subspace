export const PROJECT = "[A-Z][A-Z0-9]{1,9}";

/** The API's rule for project keys. */
export const PROJECT_KEY_PATTERN = new RegExp(`^${PROJECT}$`, "u");
