import * as v from "valibot";
import { readCommand } from "./codex-cloud-cli.ts";

// Opaque URL-unreserved tokens, not a UUID/provider naming assertion. Bound
// size and reject option-like IDs and URL dot segments before argv/URL use.
const ID = v.pipe(v.string(), v.regex(/^(?!-)(?!\.{1,2}$)[A-Za-z0-9_.~-]{1,512}$/u));

const RECEIPT = v.object({ id: ID, url: v.string() });

const ACCEPTED = v.object({ id: ID, url: v.string(), turn_id: ID, status: v.string() });

const ENVIRONMENTS = v.array(v.object({ id: v.string(), name: v.string() }));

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
export async function requireNewCloudEnvironment(executable: string, environmentId: string) {
  let environments: v.InferOutput<typeof ENVIRONMENTS>;

  try {
    environments = v.parse(ENVIRONMENTS, JSON.parse(await readCommand(executable, ["envs"])));
  } catch {
    // Preflight escapes to the runner before reservation. Parser errors can
    // quote private stdout; neither that message nor its cause may escape.
    throw new Error("Cloud environment preflight did not complete safely");
  }

  if (environments.filter((row) => row.id === environmentId).length !== 1) {
    throw new Error("Cloud configuration ID is not uniquely available to the local CLI");
  }
}

export async function submitNewCloud(
  executable: string,
  environmentId: string,
  prompt: string,
  model: string | null,
) {
  const output = await readCommand(
    executable,
    ["exec", "--env", environmentId, ...(model ? ["--model", model] : []), "-"],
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
    accepted.url !== `https://chatgpt.com/c/${accepted.id}` ||
    !["inProgress", "completed"].includes(accepted.status)
  ) {
    throw new Error("Cloud submission identity is ambiguous");
  }

  return { id: accepted.id, url: accepted.url, turnId: accepted.turn_id };
}

export async function corroborateNewCloudEnvironment(
  executable: string,
  threadId: string,
  environmentId: string,
): Promise<boolean> {
  // This tool has a bounded recent-thread listing, NOT pagination. Missing rows
  // or old rows without configuration metadata are recoverable, not evidence.
  const rows = v.parse(
    THREADS,
    JSON.parse(await readCommand(executable, ["list", "--limit", "100"])),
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

export async function newCloudStatus(executable: string, threadId: string, turnId: string) {
  // Do not persist/return messages, error bodies or raw output. Failed and
  // interrupted statuses exit nonzero in the CLI and fail closed via readCommand.
  const status = v.parse(ACCEPTED, JSON.parse(await readCommand(executable, ["status", threadId])));

  if (
    status.id !== threadId ||
    status.url !== `https://chatgpt.com/c/${threadId}` ||
    status.turn_id !== turnId
  ) {
    throw new Error("Cloud latest turn is not the submitted turn");
  }

  if (!["inProgress", "completed"].includes(status.status)) {
    throw new Error("Cloud turn is not safely running or completed");
  }

  return status.status === "completed" ? "ready" : "pending";
}
