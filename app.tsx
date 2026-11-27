import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { AgentTab } from "./ui/AgentPanel.tsx";
import {
  AgentHeaderActions,
  AgentHeaderTitle,
  AgentList,
  AgentsPage,
  TaskTab,
  useAgentsBadge,
} from "./ui/AgentsApp.tsx";

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "home",
    title: "Agents",
    icon: "Bot",
    path: "home",
    component: AgentsPage,
    experimental_sidebar: AgentList,
    experimental_headerTitle: AgentHeaderTitle,
    headerContent: AgentHeaderActions,
    experimental_useBadge: useAgentsBadge,
  });
  app.slots.experimental_tab({
    context: { kind: "nav-panel", panelId: "home" },
    availability: "action",
    id: "task",
    title: "Task",
    icon: "ListTodo",
    component: TaskTab,
    layout: "flush",
  });
  app.slots.experimental_tab({
    context: { kind: "nav-panel", panelId: "home" },
    availability: "fixed",
    id: "agent",
    title: "Agent",
    icon: "Info",
    component: AgentTab,
    layout: "flush",
  });
});
