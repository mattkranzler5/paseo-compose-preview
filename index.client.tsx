import type { PluginClientContext } from "@getpaseo/plugin/client";
import { PreviewPanel } from "./client/panel";
import { PreviewSettings } from "./client/settings";

export default function contribute(client: PluginClientContext) {
  client.addWorkspacePanel({
    id: "preview",
    title: "Compose Preview",
    icon: "Eye",
    locations: ["explorer", "workspace"],
    minWidth: 300,
    Component: PreviewPanel,
  });
  client.addCommandCenterItem({
    id: "open-compose-preview",
    title: "Open Compose Preview",
    icon: "Eye",
    context: "workspace",
    onSelect({ workspaceLayout }) {
      workspaceLayout.open({ panelId: "preview" });
    },
  });
  client.addSettingsScreen({
    id: "compose-preview",
    title: "Compose Preview",
    icon: "Eye",
    Component: PreviewSettings,
  });
  return () => {};
}
