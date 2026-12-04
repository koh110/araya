import type { PluginServerContext } from "@getpaseo/plugin/server";
import { registerInboxHandlers } from "./server/inbox";

export default function contribute(server: PluginServerContext) {
  registerInboxHandlers(server);
  return () => {};
}
