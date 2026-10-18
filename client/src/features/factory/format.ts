const names = new Map([
  ["configured", "Configured"],
  ["software_queued", "Queued"],
  ["qa_queued", "QA queued"],
  ["implementing", "Implementing"],
  ["in_qa", "In QA"],
  ["qa_passed", "Passed"],
  ["qa_failed", "Failed"],
  ["blocked", "Blocked"],
  ["prepped", "Prepped"],
  ["received", "Received"],
  ["passed", "Passed"],
  ["failed", "Failed"],
  ["running", "Running"],
  ["succeeded", "Completed"],
  ["quarantined", "Needs review"],
  ["reserved", "Starting"],
  ["stopped", "Stopped"],
  ["idle", "Idle"],
  ["starting", "Starting"],
  ["complete", "Complete"],
  ["incomplete", "Incomplete"],
  ["unavailable", "Unavailable"],
]);

export type StatusTone = "success" | "warning" | "active" | "qa" | "neutral";

export function statusLabel(status: string) {
  return names.get(status) ?? status.replaceAll("_", " ");
}

export function statusTone(status: string): StatusTone {
  if (["passed", "qa_passed", "succeeded", "complete", "configured"].includes(status)) {
    return "success";
  }

  if (["blocked", "quarantined", "failed", "qa_failed", "incomplete"].includes(status)) {
    return "warning";
  }

  if (status === "in_qa") {
    return "qa";
  }

  if (["running", "implementing", "starting", "reserved"].includes(status)) {
    return "active";
  }

  return "neutral";
}

export function relativeTime(value: string) {
  const elapsed = Math.max(0, Date.now() - Date.parse(value));

  if (elapsed < 60_000) {
    return "Just now";
  }

  if (elapsed < 3_600_000) {
    return `${Math.floor(elapsed / 60_000)}m ago`;
  }

  if (elapsed < 86_400_000) {
    return `${Math.floor(elapsed / 3_600_000)}h ago`;
  }

  return new Date(value).toLocaleDateString("en", { month: "short", day: "numeric" });
}

export function safeLink(value: string | null) {
  if (!value) {
    return undefined;
  }

  try {
    const url = new URL(value);

    return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}
