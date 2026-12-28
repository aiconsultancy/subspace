# Retry a project overview section

If the timeline, open decisions or trackers fail to load, choose **Retry
milestones**, **Retry decisions** or **Retry trackers**. The rest of the
overview stays open. When a refresh fails, the section keeps its last results.
Retry moves keyboard focus to the section heading while the results load.
If a retry finds no milestones, open decisions or trackers, the section says so
and keeps the heading.

## Mock example

Open this path in mock mode. The three failures cover the initial
milestone request and both automatic retries.

```text
/projects/PLAT?as=admin&latency=0&fail=503:/projects/PLAT/milestones&fail=503:/projects/PLAT/milestones&fail=503:/projects/PLAT/milestones
```

Choose **Retry milestones**. The timeline returns.

![Dark theme comparison](evidence/card-dark.png)
![Light theme comparison](evidence/card-light.png)
