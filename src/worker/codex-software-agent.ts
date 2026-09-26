import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as v from "valibot";
import type { SoftwareAgentInput } from "../dispatcher/local-software-process-launcher.ts";
import { SOFTWARE_REPOSITORIES, type SoftwareRepositoryName } from "../tasks/repositories.ts";
import type { SoftwareAgent } from "./software-worker.ts";
import { SpawnCommandRunner, type CommandRunner } from "./command-runner.ts";
import type { SoftwareWorkspace } from "./product-software-workspace.ts";
import type {
  PublishedSoftware,
  SoftwareChangeDescription,
  SoftwarePublisher,
} from "./software-publisher.ts";
import {
  appendCodexMcpArguments,
  appendCodexReasoningEffortArgument,
  NO_MCP_OVERRIDES,
  type CodexMcpConfiguration,
  type CodexReasoningEffort,
} from "./codex-mcp.ts";

export class CodexSoftwareAgent implements SoftwareAgent {
  private readonly workspace: SoftwareWorkspace;
  private readonly publisher: SoftwarePublisher;
  private readonly instructions: string;
  private readonly executable: string;
  private readonly model: string | undefined;
  private readonly reasoningEffort: CodexReasoningEffort | undefined;
  private readonly mcpConfiguration: CodexMcpConfiguration;
  private readonly commandRunner: CommandRunner;

  constructor(
    workspace: SoftwareWorkspace,
    publisher: SoftwarePublisher,
    instructions: string,
    executable = "codex",
    model?: string,
    reasoningEffort?: CodexReasoningEffort,
    mcpConfiguration: CodexMcpConfiguration = NO_MCP_OVERRIDES,
    commandRunner: CommandRunner = new SpawnCommandRunner(),
  ) {
    this.workspace = workspace;
    this.publisher = publisher;
    this.instructions = instructions;
    this.executable = executable;
    this.model = model;
    this.reasoningEffort = reasoningEffort;
    this.mcpConfiguration = mcpConfiguration;
    this.commandRunner = commandRunner;
  }

  async run(input: SoftwareAgentInput): Promise<PublishedSoftware | null> {
    const prepared = await this.workspace.prepare(input);

    const resultPath = join(
      prepared.path,
      `.factory-software-result-${input.request.attemptId}.json`,
    );

    const schemaPath = join(
      prepared.path,
      `.factory-software-result-${input.request.attemptId}.schema.json`,
    );

    await writeFile(schemaPath, JSON.stringify(SOFTWARE_RESULT_JSON_SCHEMA), {
      encoding: "utf8",
      mode: 0o600,
    });
    await rm(resultPath, { force: true });

    const args = [
      "exec",
      "--cd",
      prepared.path,
      "--skip-git-repo-check",
      "--sandbox",
      "workspace-write",
      "--json",
      "--color",
      "never",
      "--output-schema",
      schemaPath,
      "--output-last-message",
      resultPath,
    ];

    if (this.model) {
      args.push("--model", this.model);
    }

    appendCodexReasoningEffortArgument(args, this.reasoningEffort);
    appendCodexMcpArguments(args, this.mcpConfiguration);

    args.push("-");

    try {
      if (
        !(await this.commandRunner.run(
          this.executable,
          args,
          createSoftwarePrompt(input, this.instructions),
        ))
      ) {
        throw new Error("Codex software agent exited without a successful result");
      }

      const changed = await this.workspace.changed(prepared);

      if (changed.length === 0) {
        throw new Error("Codex software agent completed without changing a repository");
      }

      const descriptions = await readSoftwareResult(resultPath, changed);

      const repositories = [...descriptions.entries()]
        .toSorted(
          ([left], [right]) =>
            SOFTWARE_REPOSITORIES.indexOf(left) - SOFTWARE_REPOSITORIES.indexOf(right),
        )
        .map(([name, description]) => ({
          name,
          ...prepared.repositories[name],
          description,
        }));

      return this.publisher.publish(repositories, input.request.task);
    } finally {
      await Promise.allSettled([rm(schemaPath, { force: true }), rm(resultPath, { force: true })]);
    }
  }
}

export function createSoftwarePrompt(input: SoftwareAgentInput, instructions: string): string {
  const { task } = input.request;
  const summary = task.summary ?? "Not provided";
  const taskTypes = task.taskTypes.length > 0 ? task.taskTypes.join(", ") : "Not specified";
  const qaReport = input.request.qaReport;

  return [
    instructions,
    "",
    "Implement the task using the provided product repositories.",
    "Change only the repositories necessary to complete the task.",
    "The current task description is authoritative; use linked pull requests as context, never to override an explicit task requirement.",
    "",
    `Task ID: ${task.externalId ?? task.id}`,
    `Factory task ID: ${task.id}`,
    `Title: ${task.title}`,
    `Summary: ${summary}`,
    `Complexity: ${task.complexity}`,
    `Task types: ${taskTypes}`,
    `Existing pull requests: ${
      task.pullRequests.length > 0
        ? task.pullRequests
            .map(
              (pullRequest) =>
                `${pullRequest.repository}: ${pullRequest.url} (${pullRequest.branch})`,
            )
            .join(", ")
        : "None"
    }`,
    "",
    "Task description:",
    "<task-description>",
    task.description,
    "</task-description>",
    ...(qaReport
      ? [
          "",
          "Latest independent QA report:",
          "<qa-report>",
          `Outcome: ${qaReport.outcome}`,
          `Summary: ${qaReport.summary}`,
          `Blocking reason: ${qaReport.blockingReason ?? "None"}`,
          "Checks:",
          ...qaReport.checks.map(
            (check) =>
              `- [${check.status}] ${check.name}\n  Expected: ${check.expected}\n  Observed: ${check.observed}`,
          ),
          "</qa-report>",
        ]
      : []),
    "",
    "Factory-specific boundaries:",
    "- Do not commit, push, merge branches, open pull requests, or update Notion.",
    "- The factory owns publication.",
    "- Before finishing, make the repository pre-commit hook pass, including any generated metadata the clean workspace requires.",
    "- Leave the completed and validated changes in the working tree.",
    "- In your final response, describe what you actually changed in each modified repository and list the validation commands and results; this becomes the pull request body.",
  ].join("\n");
}

const SOFTWARE_RESULT_SCHEMA = v.object({
  repositories: v.array(
    v.object({
      repository: v.picklist(SOFTWARE_REPOSITORIES),
      summary: v.pipe(v.string(), v.nonEmpty()),
      testing: v.pipe(v.array(v.pipe(v.string(), v.nonEmpty())), v.nonEmpty()),
    }),
  ),
});

const SOFTWARE_RESULT_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["repositories"],
  properties: {
    repositories: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["repository", "summary", "testing"],
        properties: {
          repository: { type: "string", enum: SOFTWARE_REPOSITORIES },
          summary: { type: "string", minLength: 1 },
          testing: {
            type: "array",
            minItems: 1,
            items: { type: "string", minLength: 1 },
          },
        },
      },
    },
  },
} as const;

async function readSoftwareResult(
  path: string,
  changed: readonly SoftwareRepositoryName[],
): Promise<ReadonlyMap<SoftwareRepositoryName, SoftwareChangeDescription>> {
  let result: v.InferOutput<typeof SOFTWARE_RESULT_SCHEMA>;

  try {
    result = v.parse(SOFTWARE_RESULT_SCHEMA, JSON.parse(await readFile(path, "utf8")));
  } catch {
    throw new Error("Codex software agent did not return a valid pull request description");
  }

  const descriptions = new Map<SoftwareRepositoryName, SoftwareChangeDescription>(
    result.repositories.map(({ repository, summary, testing }) => [
      repository,
      { summary, testing },
    ]),
  );

  if (descriptions.size !== result.repositories.length) {
    throw new Error("Codex software agent returned duplicate pull request descriptions");
  }

  for (const repository of changed) {
    if (!descriptions.has(repository)) {
      throw new Error(`Codex software agent did not describe changes for ${repository}`);
    }
  }

  const changedRepositories = new Set(changed);

  for (const repository of descriptions.keys()) {
    if (!changedRepositories.has(repository)) {
      throw new Error(`Codex software agent described unchanged repository ${repository}`);
    }
  }

  return descriptions;
}
