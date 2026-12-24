# Choose project repositories

Open **GitHub repositories** on the project overview or in **Project settings**.
Select up to 50 repositories. At 50, clear a selection to choose another.
**Save repositories** becomes available when the selection differs from the
saved links and both the catalogue and project links are up to date.

If reading either list fails, choose **Retry**. This reloads both lists
and keeps your unsaved choices. It does not submit changes. If the project
version changes or a selected repository leaves the available choices,
review the warning and discard the draft to start from the current links.

## Mock example

Open this path on the mock server. The three failure parameters cover the
first request and the two automatic retries. Choose **Retry** to load the
saved link. Clear it and select it again to check that saving is disabled.

```text
/projects/PLAT?as=admin&latency=0&fail=503:/projects/PLAT/repositories&fail=503:/projects/PLAT/repositories&fail=503:/projects/PLAT/repositories
```

![Dark theme comparison](evidence/card-dark.png)
![Light theme comparison](evidence/card-light.png)
