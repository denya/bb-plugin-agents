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
import { BoardPage } from "./ui/Board.tsx";
import { AGENT_ICONS } from "./ui/icons.tsx";
import {
  ThreadAgentHeaderRow,
  ThreadAgentInfoRow,
  threadAgentAction,
  threadAgentRowMark,
} from "./ui/ThreadAgent.tsx";
import { WorkerDefaultSettings } from "./ui/WorkerDefaultSettings.tsx";
import { WorkerToggle } from "./ui/WorkerToggle.tsx";

export default definePluginApp((app) => {
  for (const icon of AGENT_ICONS) app.experimental_icons.register(icon);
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
  // The product board: backlog and the agents' live work, one click in the rail.
  app.slots.navPanel({
    id: "board",
    title: "Board",
    icon: "agents-board",
    path: "board",
    component: BoardPage,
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
  // The agent of a thread, on BB's own thread surfaces.
  app.slots.experimental_threadAction(threadAgentAction);
  app.slots.experimental_threadHeaderRow({
    id: "agent",
    order: 50,
    component: ThreadAgentHeaderRow,
  });
  app.slots.experimental_threadInfoRow({
    id: "agent",
    group: "1_thread",
    component: ThreadAgentInfoRow,
  });
  app.slots.experimental_threadRowMetadata(threadAgentRowMark);
  // One switch in BB's sidebar footer: agents' work threads in BB's own list.
  app.experimental_sidebarFooter.register({
    kind: "disclosure",
    id: "worker-threads",
    label: "Show or hide agents' threads",
    icon: "agents-eye",
    component: WorkerToggle,
  });
  app.slots.settingsSection({
    id: "worker-model",
    title: "Default worker model",
    description: "Background work runs on it when a task names no model and no routing row fits.",
    component: WorkerDefaultSettings,
  });
});
