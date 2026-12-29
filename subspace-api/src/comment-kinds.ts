export const discussionKinds = ["comment", "update"] as const;
export const commentKinds = [...discussionKinds, "status"] as const;
