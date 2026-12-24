# Grant OfficerCode independently

Upgrade the API and apply its migration before deploying the web app.
Existing admirals and fleet administrators keep their access. New grants
start with OfficerCode off. The fleet must also offer the service.

In **People → Fleet access**, select the fleet and person. Set the role to
**Admiral** or **Fleet administrator**, then choose **Allow OfficerCode**
and save. Clearing it leaves the other permissions unchanged. Changing
the role to **Observer** clears all three optional permissions. You can
give up your own access, but someone else must restore it.

The example uses a mock fleet. The roster and editor show the new grant.
**Your effective access** shows the signed-in person's permission separately
from service availability.

![Dark theme comparison](evidence/card-dark.png)
![Light theme comparison](evidence/card-light.png)
