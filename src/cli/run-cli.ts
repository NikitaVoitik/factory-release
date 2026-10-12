import { parseArgs } from "node:util";
import * as v from "valibot";
import { TASK_INPUT_SCHEMA } from "../tasks/task-input.ts";
import { runNamedAgent } from "../worker/named-agent-run.ts";
import { runConversationCli } from "./conversation-cli.ts";
import { runDeployCli } from "./deploy-cli.ts";

export interface CliDependencies {
  readonly apiUrl: string;
  readonly fetch: typeof fetch;
  readonly readFile: (path: string) => string;
  readonly write: (output: string) => void;
}

export async function runCli(
  args: readonly string[],
  dependencies: CliDependencies,
): Promise<void> {
  const [resource, action, ...commandArgs] = args;

  if (resource === "deploy") {
    await runDeployCli(args.slice(1), dependencies.write);

    return;
  }

  if (resource === "agent" && action === "run") {
    const [name, ...options] = commandArgs;

    if (!name) {
      throw new Error(usage());
    }

    const { values } = parseArgs({
      args: options,
      options: { "message-file": { type: "string" } },
      strict: true,
    });

    if (!values["message-file"]) {
      throw new Error(usage());
    }

    const { reply, artifactPath } = await runNamedAgent(
      name,
      dependencies.readFile(values["message-file"]),
    );

    dependencies.write(reply);
    dependencies.write(`Local reply artifact: ${artifactPath}`);

    return;
  }

  if (resource === "agent" && action === "conversation") {
    await runConversationCli(commandArgs, dependencies.readFile, dependencies.write);

    return;
  }

  if (resource !== "task") {
    throw new Error(usage());
  }

  if (action === "add") {
    await addTask(commandArgs, dependencies);

    return;
  }

  if (action === "add-notion" && commandArgs.length === 1) {
    const [url] = commandArgs;

    if (!url) {
      throw new Error(usage());
    }

    await requestAndWrite(
      `${dependencies.apiUrl}/tasks/notion`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url }),
      },
      dependencies,
    );

    return;
  }

  if (action === "show" && commandArgs.length === 1) {
    const [identifier] = commandArgs;

    if (!identifier) {
      throw new Error(usage());
    }

    await requestAndWrite(
      `${dependencies.apiUrl}/tasks/${encodeURIComponent(identifier)}`,
      undefined,
      dependencies,
    );

    return;
  }

  if (action === "qa-report" && commandArgs.length === 1) {
    const [identifier] = commandArgs;

    if (!identifier) {
      throw new Error(usage());
    }

    await requestAndWrite(
      `${dependencies.apiUrl}/tasks/${encodeURIComponent(identifier)}/qa-report`,
      undefined,
      dependencies,
    );

    return;
  }

  throw new Error(usage());
}

async function addTask(args: readonly string[], dependencies: CliDependencies): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      title: { type: "string" },
      "description-file": { type: "string" },
      complexity: { type: "string" },
    },
    strict: true,
  });

  if (!values.title || !values["description-file"] || !values.complexity) {
    throw new Error("task add requires --title, --description-file, and --complexity");
  }

  const input = v.parse(TASK_INPUT_SCHEMA, {
    source: "cli",
    title: values.title,
    description: dependencies.readFile(values["description-file"]),
    complexity: values.complexity,
  });

  await requestAndWrite(
    `${dependencies.apiUrl}/tasks`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    },
    dependencies,
  );
}

async function requestAndWrite(
  url: string,
  init: RequestInit | undefined,
  dependencies: CliDependencies,
): Promise<void> {
  const response = await dependencies.fetch(url, init);
  const body = await response.text();

  if (!response.ok) {
    throw new Error(`Coordinator returned ${response.status}: ${body}`);
  }

  dependencies.write(body);
}

function usage(): string {
  return [
    "Usage:",
    "  factory task add --title <title> --description-file <path> --complexity <size>",
    "  factory task add-notion <page-url>",
    "  factory task show <task-id>",
    "  factory task qa-report <task-id>",
    "  factory agent run <name> --message-file <path>",
    "  factory agent conversation start <name> --message-file <path>",
    "  factory agent conversation continue <conversation-id> --message-file <path>",
    "  factory agent conversation remote-continue <conversation-id> --message-file <path>",
    "  factory agent conversation status <conversation-id>",
    "  factory agent conversation recover <conversation-id> --expected-version <number> --expected-claim-id <uuid> --acknowledge-interruption",
    "  factory deploy coordinator --instance-id <id> --region <region> --image <repository@sha256> (--first-install|--restore-host|--replace) [--plan]",
    "  factory deploy status --instance-id <id> --region <region> --command-id <id>",
  ].join("\n");
}
