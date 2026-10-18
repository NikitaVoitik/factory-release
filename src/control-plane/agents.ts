import { loadAgentConfig } from "../worker/agent-config.ts";
import type { ControlAgent } from "./contracts.ts";

const roles = [
  {
    name: "software",
    label: "Software",
    description: "Implements tasks and publishes pull requests.",
  },
  {
    name: "qa",
    label: "Quality assurance",
    description: "Tests candidates and publishes verified evidence.",
  },
  {
    name: "analyst",
    label: "Analyst",
    description: "Investigates requests and prepares implementation tasks.",
  },
  { name: "jev", label: "Router", description: "Selects the right agent for Slack requests." },
];

export async function controlAgents(): Promise<ControlAgent[]> {
  return await Promise.all(
    roles.map(async (role) => {
      try {
        const config = await loadAgentConfig(role.name);

        return {
          ...role,
          available: true,
          model: config.codex.model,
          reasoningEffort: config.codex.reasoningEffort,
          workspace: config.workspace,
          invocations: Object.keys(config.invocations),
          mcps: config.codex.mcps.enabled,
          plugins: config.codex.plugins.enabled,
        };
      } catch {
        return {
          ...role,
          available: false,
          model: null,
          reasoningEffort: null,
          workspace: null,
          invocations: [],
          mcps: [],
          plugins: [],
        };
      }
    }),
  );
}
