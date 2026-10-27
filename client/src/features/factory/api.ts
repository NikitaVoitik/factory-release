import * as v from "valibot";
import {
  CONTROL_DETAIL_SCHEMA,
  CONTROL_SNAPSHOT_SCHEMA,
  type ControlAction,
  type ControlDetail,
  type ControlSnapshot,
} from "@/lib/contracts";

const messages = new Map([
  [
    "factory_not_configured",
    "The Factory connection is not configured. Set the API origin and management credential on the Next.js server.",
  ],
  ["sign_in_required", "Your session expired. Sign in again to continue."],
  [
    "task_changed",
    "This task changed while you were viewing it. Refresh its details before retrying.",
  ],
  [
    "factory_unreachable",
    "Factory could not be reached. The action may have been accepted; refresh the current state before trying again.",
  ],
]);

function responseError(body: string) {
  const parsed = v.safeParse(
    v.pipe(v.string(), v.parseJson(), v.object({ error: v.string() })),
    body,
  );

  return parsed.success
    ? (messages.get(parsed.output.error) ??
        "Factory could not complete this request. Refresh its current state and try again.")
    : "Factory returned an unexpected response. Please try refreshing.";
}

async function request(path: string, init?: RequestInit) {
  const response = await fetch("/api/factory/" + path, { cache: "no-store", ...init });
  const text = await response.text();

  if (!response.ok) {
    throw new Error(responseError(text));
  }

  return text;
}

export async function fetchSnapshot(): Promise<ControlSnapshot> {
  return v.parse(
    v.pipe(v.string(), v.parseJson(), CONTROL_SNAPSHOT_SCHEMA),
    await request("snapshot"),
  );
}

export async function fetchTask(id: string): Promise<ControlDetail> {
  return v.parse(
    v.pipe(v.string(), v.parseJson(), CONTROL_DETAIL_SCHEMA),
    await request("tasks/" + encodeURIComponent(id)),
  );
}

export async function sendAction(command: ControlAction) {
  await request("actions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(command),
  });
}

export const actionMessages: Record<ControlAction["action"], string> = {
  pause: "Admission paused. Current agents will finish.",
  resume: "Admission resumed.",
  "import-notion": "Task imported into Factory.",
  "retry-software": "Implementation queued.",
  "retry-qa": "QA queued.",
  "sync-evidence": "Pending evidence delivery checked.",
};
