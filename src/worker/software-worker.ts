import { text } from "node:stream/consumers";
import * as v from "valibot";
import {
  SOFTWARE_WORKER_PROCESS_INPUT_SCHEMA,
  type SoftwareAgentInput,
  type SoftwareWorkerProcessInput,
} from "../dispatcher/local-software-process-launcher.ts";
import { SpawnCommandRunner, type OutputCommandRunner } from "./command-runner.ts";
import type { PublishedSoftware } from "./software-publisher.ts";

export interface SoftwareAgent {
  run(input: SoftwareAgentInput): Promise<PublishedSoftware | null>;
}

export interface SoftwareWorkerDependencies {
  readonly agent: SoftwareAgent;
  readonly fetch: typeof fetch;
  readonly reportError?: (error: Error) => void;
}

export async function runSoftwareWorker(
  input: SoftwareWorkerProcessInput,
  dependencies: SoftwareWorkerDependencies,
): Promise<void> {
  let publication: PublishedSoftware | null = null;

  try {
    const { authorization: _authorization, ...agentInput } = input;
    publication = await dependencies.agent.run(agentInput);
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));

    (dependencies.reportError ?? console.error)(failure);
    publication = null;
  }

  const resultUrl = publication ? input.resultUrls.prepped : input.resultUrls.failed;

  const response = await dependencies.fetch(resultUrl, {
    method: "POST",
    headers: {
      authorization: `Bearer ${input.authorization.bearerToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(publication),
  });

  if (!response.ok) {
    throw new Error(`Coordinator rejected worker result with status ${response.status}`);
  }
}

export class CommandSoftwareAgent implements SoftwareAgent {
  private readonly executable: string;
  private readonly args: readonly string[];
  private readonly commandRunner: OutputCommandRunner;

  constructor(
    executable: string,
    args: readonly string[] = [],
    commandRunner: OutputCommandRunner = new SpawnCommandRunner(),
  ) {
    this.executable = executable;
    this.args = args;
    this.commandRunner = commandRunner;
  }

  async run(input: SoftwareAgentInput): Promise<PublishedSoftware | null> {
    const output = await this.commandRunner.read(
      this.executable,
      this.args,
      JSON.stringify(input.request),
    );

    try {
      return v.parse(
        v.object({
          publications: v.array(
            v.object({
              repository: v.picklist([
                "client",
                "server",
                "parser",
                "social-data-package",
                "admin_pannel",
                "extension",
                "signaling",
                "lambdas",
                "viral_scraper",
              ]),
              branch: v.pipe(v.string(), v.nonEmpty()),
              url: v.pipe(v.string(), v.url()),
            }),
          ),
        }),
        JSON.parse(output ?? "null"),
      );
    } catch {
      return null;
    }
  }
}

export function parseSoftwareWorkerInput(serialized: string): SoftwareWorkerProcessInput {
  return v.parse(SOFTWARE_WORKER_PROCESS_INPUT_SCHEMA, JSON.parse(serialized));
}

/* v8 ignore next -- process entrypoint adapter; parsing is tested separately */
export async function readSoftwareWorkerInput(): Promise<SoftwareWorkerProcessInput> {
  return parseSoftwareWorkerInput(await text(process.stdin));
}
