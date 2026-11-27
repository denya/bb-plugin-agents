import { definePluginApp } from "@get-bb/plugin-sdk/app";

function AgentsPage() {
  return <div className="p-4 text-sm text-muted-foreground">Agents</div>;
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "home",
    title: "Agents",
    icon: "Bot",
    path: "home",
    component: AgentsPage,
  });
});
