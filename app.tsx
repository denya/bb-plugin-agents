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
import { AllRoutines } from "./ui/AllRoutines.tsx";
import { CirclesSettings } from "./ui/CirclesSettings.tsx";
import { AGENT_ICONS } from "./ui/icons.tsx";
import { mountSwitcherKey, SwitcherOverlay, toggleSwitcher } from "./ui/Switcher.tsx";
import {
  ThreadAgentHeaderRow,
  ThreadAgentInfoRow,
  threadAgentAction,
  threadAgentRowMark,
  threadSectionAction,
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
  // B-211: the agent switcher: Cmd+K inside Agents, the header button, and
  // the palette command (Mod+Shift+K, free in core on 01.12).
  app.slots.experimental_appOverlay({ id: "switcher", component: SwitcherOverlay });
  app.commands.register({
    id: "switch-agent",
    title: "Switch agent…",
    defaultShortcut: { key: "k", mod: true, shift: true },
    run: () => {
      toggleSwitcher();
    },
  });
  app.contentScripts.register({ id: "switcher-key", mount: mountSwitcherKey });
  // The agent of a thread, on BB's own thread surfaces.
  app.slots.experimental_threadAction(threadAgentAction);
  app.slots.experimental_threadAction(threadSectionAction);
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
    id: "circles",
    title: "Circles",
    description: "Choose who communicates between agent groups.",
    component: CirclesSettings,
  });
  // B-185: every agent's routines in one place.
  app.slots.settingsSection({
    id: "routines",
    title: "Routines",
    description: "Every agent's routines in one list, grouped by agent.",
    component: AllRoutinesSettings,
  });
  app.slots.settingsSection({
    id: "worker-model",
    title: "Default worker model",
    description: "Background work runs on it when a task names no model and no routing row fits.",
    component: WorkerDefaultSettings,
  });
});

function AllRoutinesSettings() {
  return <AllRoutines />;
}
