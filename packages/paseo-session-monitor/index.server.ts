import type { PluginServerContext } from "@getpaseo/plugin/server";
import { registerMonitorHandlers } from "./server/monitor";

export default function contribute(server: PluginServerContext) {
  registerMonitorHandlers(server);
  return () => {};
}
