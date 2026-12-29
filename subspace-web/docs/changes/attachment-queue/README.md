# Cancel active and queued uploads

1. Start the mock app with `mise run dev:mock` from `subspace-web`.
2. Open `/projects/PLAT?as=admin&latency=6000`. The delay keeps the queue
   visible while you check it.
3. In **Files**, choose **Add files** and select three small Markdown files
   together. Two uploads start and the third shows **Queued**.
4. Choose **Cancel** on an active upload. The queued file starts. Repeat
   with three files and cancel the queued one. Both active uploads continue.

![Dark theme showing two active uploads and one queued file with Cancel controls](evidence/card-dark.png)

![Light theme showing two active uploads and one queued file with Cancel controls](evidence/card-light.png)
