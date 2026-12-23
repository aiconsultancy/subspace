import { app, authentication, pages } from "@microsoft/teams-js";
import { renderTab } from "@/pages/teams-files/render-tab.tsx";

await renderTab({ app, authentication, pages });
