# Retry the attachment list

If the file list fails to load, choose **Retry** in **Attachments**.
This reads the list again without uploading any files or reloading the issue.
If a refresh fails, the panel keeps the last list and shows a notice.
Keyboard focus stays on **Retry** while the list loads. It then moves to the
panel's heading, or to **Add files** if the issue has no files.

Viewers can retry too. After a successful read, the panel disappears for
viewers if the issue has no files.

## Mock example

Open the following path on the mock server. The three failure parameters
cover the initial request and both automatic retries. Choose **Retry** to
see the files, including budget.xlsx.

```text
/issues/PLAT-31?as=admin&latency=0&fail=503:/issues/PLAT-31/attachments&fail=503:/issues/PLAT-31/attachments&fail=503:/issues/PLAT-31/attachments
```

![Dark theme comparison](evidence/card-dark.png)
![Light theme comparison](evidence/card-light.png)
