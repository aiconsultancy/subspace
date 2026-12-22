# Issue property autosave

On PLAT-31 in mock mode, remove the owner and untick **api** in
**Labels**. The assignee stays the same and label changes save with the
picker open. Each write uses the last acknowledged issue version.
A conflict pauses autosave until the person reviews the refreshed issue.

Both comparisons show the Properties panel in Chromium at 1440 × 1100.
The snapshots come from the mock admin account at
`/issues/PLAT-31?as=admin&latency=0`.

| Theme                  | Before                     | After                    | Review card                    |
| ---------------------- | -------------------------- | ------------------------ | ------------------------------ |
| Twilight Two           | [Before](before-dark.png)  | [After](after-dark.png)  | [Comparison](review-dark.png)  |
| Subspace Channel Light | [Before](before-light.png) | [After](after-light.png) | [Comparison](review-light.png) |
