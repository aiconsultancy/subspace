# Repository usage

The catalogue checks each visible project directly under the initiative, including archived projects.
It reuses the project repository cache. A cold cache needs one read per project.
The server also checks links outside your view. If the catalogue or links change
while the confirmation is open, close it and review the list before trying again.

Open `/admin/access?as=admin&latency=0&initiative=00000000-0000-4000-8000-000000000101` in mock mode with the admin persona. Scroll to Fleets and repositories. Check that the linked project opens and that Remove is disabled. Add an unused repository and check both Cancel and Remove repository in the confirmation.

![Dark theme](evidence/card-dark.png)

![Light theme](evidence/card-light.png)
