import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { ArayaHomeScreen } from "./araya-home.tsx";

function ArayaSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Bot"
      active={currentScreen?.screenId === "monitor"}
      onPress={() => {
        return openScreen({ screenId: "monitor" });
      }}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  client.addScreen({ id: "monitor", title: "Araya", Component: ArayaHomeScreen });
  client.addSidebarHeaderItem({
    id: "session-monitor",
    title: "Araya",
    Component: ArayaSidebarItem,
  });
  return () => {};
}
