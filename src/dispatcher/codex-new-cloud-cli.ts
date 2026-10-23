import * as v from "valibot";
import { fileURLToPath } from "node:url";
import type { CodexReasoningEffort } from "../worker/codex-mcp.ts";
import { readCommand } from "./codex-cloud-cli.ts";

// Opaque URL-unreserved tokens, not a UUID/provider naming assertion. Bound
// size and reject option-like IDs and URL dot segments before argv/URL use.
const ID = v.pipe(v.string(), v.regex(/^(?!-)(?!\.{1,2}$)[A-Za-z0-9_.~-]{1,512}$/u));

const ACTOR = v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/u));

const RECEIPT = v.object({ id: ID, url: v.string(), auth_actor: ACTOR });

const ACCEPTED = v.object({ ...RECEIPT.entries, turn_id: ID, status: v.string() });

const ENVIRONMENTS = v.array(v.object({ id: v.string(), name: v.string(), auth_actor: ACTOR }));

function command(executable: string | undefined, args: string[], stdin?: string) {
  return executable
    ? readCommand(executable, args, stdin)
    : readCommand(
        process.execPath,
        [fileURLToPath(new URL("./codex-native-cli.ts", import.meta.url)), ...args],
        stdin,
      );
}

const THREADS = v.array(
  v.object({
    id: ID,
    environments: v.optional(
      v.nullable(
        v.array(
          v.object({
            environmentConfigId: v.optional(v.string()),
          }),
        ),
      ),
    ),
  }),
);

// A local CLI/auth check only: version_id is descriptive, not proof of the
// version or Git ref that exec will resolve. Auth remains wholly in the CLI.
export async function requireNewCloudEnvironment(
  executable: string | undefined,
  environmentId: string,
) {
  let environments: v.InferOutput<typeof ENVIRONMENTS>;

  try {
    environments = v.parse(ENVIRONMENTS, JSON.parse(await command(executable, ["envs"])));
  } catch {
    // Preflight escapes to the runner before reservation. Parser errors can
    // quote private stdout; neither that message nor its cause may escape.
    throw new Error("Cloud environment preflight did not complete safely");
  }

  const matches = environments.filter((row) => row.id === environmentId);
  const environment = matches[0];

  if (matches.length !== 1 || !environment) {
    throw new Error("Cloud configuration ID is not uniquely available to the local CLI");
  }

  return environment.auth_actor;
}

export async function submitNewCloud(
  executable: string | undefined,
  environmentId: string,
  prompt: string,
  model: string | null,
  authActor: string,
  reasoningEffort: CodexReasoningEffort | null = null,
  images: readonly string[] = [],
) {
  const output = await command(
    executable,
    [
      "exec",
      "--env",
      environmentId,
      "--auth-actor",
      authActor,
      ...(model ? ["--model", model] : []),
      ...(reasoningEffort ? ["--reasoning-effort", reasoningEffort] : []),
      ...images.flatMap((path) => ["--image", path]),
      "-",
    ],
    prompt,
  );

  // Installed CLI flushes one compact JSON line immediately on thread creation,
  // then prints a second (pretty) JSON document on turn acceptance. A nonzero
  // exit, including partial creation, is never a receipt and never retryable.
  const newline = output.indexOf("\n");

  if (newline < 0) {
    throw new Error("Cloud turn acceptance is missing");
  }

  const created = v.parse(RECEIPT, JSON.parse(output.slice(0, newline)));
  const accepted = v.parse(ACCEPTED, JSON.parse(output.slice(newline + 1)));

  if (
    created.id !== accepted.id ||
    created.url !== accepted.url ||
    created.auth_actor !== authActor ||
    accepted.auth_actor !== authActor ||
    accepted.url !== `https://chatgpt.com/c/${accepted.id}` ||
    !["inProgress", "completed"].includes(accepted.status)
  ) {
    throw new Error("Cloud submission identity is ambiguous");
  }

  return { id: accepted.id, url: accepted.url, turnId: accepted.turn_id, authActor };
}

export async function corroborateNewCloudEnvironment(
  executable: string | undefined,
  threadId: string,
  environmentId: string,
  authActor?: string,
): Promise<boolean> {
  // The owned bridge exhausts native cursor pagination. A missing row or absent
  // configuration metadata remains recoverable, never guessed as evidence.
  const rows = v.parse(
    THREADS,
    JSON.parse(
      await command(executable, [
        "list",
        "--limit",
        "100",
        ...(authActor ? ["--auth-actor", authActor] : []),
      ]),
    ),
  );

  const matches = rows.filter((row) => row.id === threadId);

  if (matches.length > 1) {
    throw new Error("Cloud thread identity is ambiguous");
  }

  const configs =
    matches[0]?.environments?.flatMap((row) =>
      row.environmentConfigId ? [row.environmentConfigId] : [],
    ) ?? [];

  if (configs.some((id) => id !== environmentId)) {
    throw new Error("Cloud configuration identity changed");
  }

  return configs.length === 1 && configs[0] === environmentId;
}

export async function newCloudStatus(
  executable: string | undefined,
  threadId: string,
  turnId: string,
  authActor: string,
) {
  // Do not persist/return messages, error bodies or raw output. Failed and
  // interrupted statuses exit nonzero in the CLI and fail closed via readCommand.
  const status = v.parse(
    ACCEPTED,
    JSON.parse(await command(executable, ["status", threadId, "--auth-actor", authActor])),
  );

  if (
    status.id !== threadId ||
    status.url !== `https://chatgpt.com/c/${threadId}` ||
    status.turn_id !== turnId ||
    status.auth_actor !== authActor
  ) {
    throw new Error("Cloud latest turn is not the submitted turn");
  }

  if (!["inProgress", "completed"].includes(status.status)) {
    throw new Error("Cloud turn is not safely running or completed");
  }

  return status.status === "completed" ? "ready" : "pending";
}
