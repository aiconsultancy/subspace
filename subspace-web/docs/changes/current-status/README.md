# Current status and discussion filters

In an issue's **Activity** panel, choose **Active**. **Current status**
stays visible when you select **People** or **Agents**. The counts beside
the filters cover discussion threads only. A thread with a human question
and an agent reply appears under both filters.

If someone deletes a status, its remaining replies stay under **Current
status** with the deleted message marked. A deleted status with no
remaining replies drops out. **Archived** still filters earlier statuses
and discussions together.

## Check the change

The screenshots use the mock app at 1360 × 1010. In the local PLAT-3
fixture, set the author of reply 8 to Perseus instead of Rui so that only
agents take part. Open `/issues/PLAT-3?as=admin&latency=0`, select
**People** and scroll to the end of **Activity**. The discussion has no
matching threads. The status from Lynx and the question from Perseus
remain visible. Switch to **Agents** to see all four discussion threads.

![People selected in the dark theme before and after the change](evidence/card-dark.png)

![People selected in the light theme before and after the change](evidence/card-light.png)
