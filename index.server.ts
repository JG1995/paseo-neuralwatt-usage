import type { PluginServerContext } from "@getpaseo/plugin/server";
import { inputSchema } from "./shared/input.js";
import { discover, discoverSession, fetchUsage } from "./server/usage.js";

export default function contribute(server: PluginServerContext) {
  server.registerUsageSource({
    id: "neuralwatt",
    label: "Neuralwatt",
    icon: "icon.svg",
    providers: ["pi", "omp", "opencode"],
    locatorEnvKeys: ["PI_CODING_AGENT_DIR"],
    input: inputSchema,
    cacheTtlMs: 120_000,
    discover: (scope) => (scope.kind === "global" ? discover() : discoverSession(scope)),
    fetch: (input: unknown) => fetchUsage(input),
  });
  return () => {};
}
