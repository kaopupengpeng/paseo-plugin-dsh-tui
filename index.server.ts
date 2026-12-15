import type { PluginServerContext } from "@getpaseo/plugin/server";
import { cleanupRoutePatches } from "./server/image-route";
import { createDshProvider } from "./server/provider";

export default function contribute(server: PluginServerContext) {
  server.registerProvider(createDshProvider());
  // Remove the temporary `--patch` overlays this process wrote for image-capable routes.
  return cleanupRoutePatches;
}
