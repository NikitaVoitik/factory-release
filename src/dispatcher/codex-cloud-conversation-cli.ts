import { fileURLToPath } from "node:url";
import * as v from "valibot";
import { CONVERSATION_BODY_BYTES, CONVERSATION_TEXT_BYTES } from "../payload-limits.ts";
import type { CodexRuntimeSettings } from "../worker/codex-runtime.ts";
import type { CloudInvocationDiagnostics } from "../worker/cloud-invocation-diagnostics.ts";
import { readCommand } from "./codex-cloud-cli.ts";

const ID = v.pipe(v.string(), v.regex(/^(?!-)(?!\.{1,2}$)[A-Za-z0-9_.~-]{1,512}$/u));

const ACTOR = v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/u));

const RECEIPT = v.object({
  id: ID,
  url: v.string(),
  auth_actor: ACTOR,
  environment_id: v.nullable(ID),
});

const ACCEPTED = v.object({
  ...RECEIPT.entries,
  turn_id: ID,
  status: v.picklist(["inProgress", "completed"]),
});

const RESULT = v.object({
  ...RECEIPT.entries,
  turn_id: ID,
  status: v.picklist(["notVisible", "inProgress", "completed", "failed", "interrupted"]),
  reply: v.nullable(v.string()),
});

async function command(
  executable: string | undefined,
  args: string[],
  input = "",
  diagnostics?: CloudInvocationDiagnostics,
) {
  try {
    return await readCommand(
      executable ?? process.execPath,
      executable
        ? args
        : [fileURLToPath(new URL("./codex-native-cli.ts", import.meta.url)), ...args],
      input,
      CONVERSATION_BODY_BYTES,
      120_000,
      diagnostics,
    );
  } catch {
    // Neither CLI/provider errors nor parser excerpts may reach Slack or logs.
    throw new Error("Cloud conversation command did not complete safely");
  }
}

function identity(
  receipt: v.InferOutput<typeof RECEIPT>,
  actor: string,
  threadId?: string,
  diagnostics?: CloudInvocationDiagnostics,
) {
  if (
    receipt.auth_actor !== actor ||
    receipt.url !== `https://chatgpt.com/c/${receipt.id}` ||
    (threadId !== undefined && receipt.id !== threadId)
  ) {
    diagnostics?.failure("identity");
    throw new Error("Cloud conversation receipt identity changed");
  }

  return {
    threadId: receipt.id,
    environmentId: receipt.environment_id,
    authActor: receipt.auth_actor,
  };
}

export async function createCloudConversation(
  executable: string | undefined,
  environmentId: string,
  authActor: string,
  model: string | null,
  diagnostics?: CloudInvocationDiagnostics,
) {
  try {
    const receipt = parseOutput(
      RECEIPT,
      await command(
        executable,
        [
          "conversation-create",
          "--env",
          environmentId,
          "--auth-actor",
          authActor,
          ...(model ? ["--model", model] : []),
        ],
        "",
        diagnostics,
      ),
      diagnostics,
    );

    const checked = identity(receipt, authActor, undefined, diagnostics);
    diagnostics?.created(receipt.id);

    return checked;
  } catch {
    throw new Error("Cloud conversation creation is uncertain; do not resubmit");
  }
}

export async function continueCloudConversation(
  executable: string | undefined,
  threadId: string,
  environmentId: string,
  authActor: string,
  prompt: string,
  settings: Pick<CodexRuntimeSettings, "model" | "reasoningEffort"> = {},
  diagnostics?: CloudInvocationDiagnostics,
  images: readonly string[] = [],
) {
  try {
    const receipt = parseOutput(
      ACCEPTED,
      await command(
        executable,
        [
          "conversation-continue",
          threadId,
          "--env",
          environmentId,
          "--auth-actor",
          authActor,
          ...(settings.model ? ["--model", settings.model] : []),
          ...(settings.reasoningEffort ? ["--reasoning-effort", settings.reasoningEffort] : []),
          ...images.flatMap((path) => ["--image", path]),
          "-",
        ],
        prompt,
        diagnostics,
      ),
      diagnostics,
    );

    const checked = identity(receipt, authActor, threadId, diagnostics);
    diagnostics?.accepted(receipt.turn_id);

    return { ...checked, turnId: receipt.turn_id };
  } catch {
    throw new Error("Cloud conversation turn acceptance is uncertain; do not resubmit");
  }
}

export async function readCloudConversationTurn(
  executable: string | undefined,
  threadId: string,
  turnId: string,
  environmentId: string,
  authActor: string,
  diagnostics?: CloudInvocationDiagnostics,
) {
  try {
    const result = parseOutput(
      RESULT,
      await command(
        executable,
        ["conversation-turn", threadId, turnId, "--env", environmentId, "--auth-actor", authActor],
        "",
        diagnostics,
      ),
      diagnostics,
    );

    const receipt = identity(result, authActor, threadId, diagnostics);

    if (result.turn_id !== turnId || receipt.environmentId !== environmentId) {
      diagnostics?.failure("identity");
      throw new Error("Cloud conversation turn result is invalid");
    }

    diagnostics?.observed(result.status);

    if (
      result.status === "completed"
        ? !result.reply?.trim() || Buffer.byteLength(result.reply) > CONVERSATION_TEXT_BYTES
        : result.reply !== null
    ) {
      diagnostics?.failure("result");
      throw new Error("Cloud conversation turn result is invalid");
    }

    return { ...receipt, turnId: result.turn_id, status: result.status, reply: result.reply };
  } catch {
    throw new Error("Cloud conversation turn could not be read safely");
  }
}

function parseOutput<Schema extends v.GenericSchema>(
  schema: Schema,
  text: string,
  diagnostics?: CloudInvocationDiagnostics,
): v.InferOutput<Schema> {
  let value: unknown;

  try {
    value = JSON.parse(text);
  } catch {
    diagnostics?.failure("json");
    throw new Error("Cloud conversation JSON is invalid");
  }

  try {
    return v.parse(schema, value);
  } catch {
    diagnostics?.failure("schema");
    throw new Error("Cloud conversation schema is invalid");
  }
}
