import * as v from "valibot";
import type { TaskStore } from "../persistence/task-store.ts";
import { TASK_INPUT_SCHEMA, isQaOnlyTaskSource, type TaskInput } from "../tasks/task-input.ts";
import {
  resolveQaEvidenceLink,
  validateQaEvidenceDownload,
  type QaEvidenceDownload,
} from "./qa-evidence-link.ts";

export interface QaTurnAdmission {
  readonly sessionRef: string;
  /** Persist alongside the turn; excludes reports from all earlier turns. */
  readonly afterVersion: number;
  readonly reply: string;
}

export interface QaTurnCompletion {
  readonly sessionRef: string;
  readonly attemptId: string;
  readonly reply: string;
}

/** Transport-independent QA workflow. The normal dispatcher/coordinator owns execution,
 * attempt authorization, report acceptance and independent evidence readback.
 * The caller owns durable conversation binding and calls resolveCompleted after
 * coordinator progress; no independent QA runner or conversation exists. */
export class QaTurnWorkflow {
  private readonly store: TaskStore;
  private readonly download: QaEvidenceDownload | undefined;

  constructor(store: TaskStore, download?: QaEvidenceDownload) {
    this.store = store;
    this.download = download ? validateQaEvidenceDownload(download) : undefined;
  }

  /** Associate a saved agent conversation with its stable QA task. */
  admitConversation(conversationId: string, input: TaskInput): QaTurnAdmission {
    const parsed = v.parse(TASK_INPUT_SCHEMA, input);

    if (parsed.source !== "agent" || parsed.sourceId !== conversationId) {
      throw new Error("QA conversation binding requires an agent source with its conversation ID");
    }

    const existing = this.store.getTaskBySource("agent", conversationId);

    return this.admit(existing?.id ?? null, parsed);
  }

  admit(sessionRef: string | null, input: TaskInput): QaTurnAdmission {
    const parsed = v.parse(TASK_INPUT_SCHEMA, input);
    const task = this.store.admitAgentQa(sessionRef, parsed);

    return {
      sessionRef: task.id,
      afterVersion: task.version,
      reply: `QA queued for factory task ${task.id}. This runs the regular QA checks only; it does not implement fixes or create a Notion task. Missing PR or environment details may block the checks.`,
    };
  }

  resolveCompleted(sessionRef: string, afterVersion: number): QaTurnCompletion | null {
    const task = this.store.getTask(sessionRef);

    if (!task || !isQaOnlyTaskSource(task.source)) {
      throw new Error("Session does not refer to an agent QA task");
    }

    if (!Number.isSafeInteger(afterVersion) || afterVersion < 1) {
      throw new Error("QA completion requires the admitted task version");
    }

    const history = this.store.getTaskHistory(sessionRef);
    const admission = history.find((transition) => transition.taskVersion === afterVersion);

    if (admission?.eventType !== "qa.queued" || !admission.queueEntryId) {
      throw new Error("QA completion requires the admitted QA queue version");
    }

    const started = history.find(
      (transition) =>
        transition.eventType === "qa.started" && transition.queueEntryId === admission.queueEntryId,
    );

    if (!started?.attemptId) {
      return null;
    }

    const accepted = history.find(
      (transition) =>
        transition.attemptId === started.attemptId &&
        ["qa.passed", "qa.failed", "qa.blocked"].includes(transition.eventType),
    );

    if (!accepted?.attemptId) {
      if (this.store.getWorkOrderStatus(started.attemptId)?.status === "quarantined") {
        throw new Error("QA attempt is quarantined; manual reconciliation required");
      }

      return null;
    }

    const report = this.store.getQaReport(sessionRef, accepted.attemptId);

    if (!report) {
      return {
        sessionRef,
        attemptId: accepted.attemptId,
        reply: `QA blocked — factory task ${sessionRef}, attempt ${accepted.attemptId} ended without an accepted QA report. Public QA report unavailable; no older report has been substituted.`,
      };
    }

    const link = resolveQaEvidenceLink(report, this.download);

    const lines = [
      `QA ${report.report.outcome} — factory task ${sessionRef}, attempt ${accepted.attemptId}.`,
      report.report.summary,
    ];

    if (report.report.blockingReason) {
      lines.push(`Blocked: ${report.report.blockingReason}`);
    }

    lines.push(
      link
        ? `QA report: ${link.url}`
        : "Public QA report unavailable for this attempt; no older report has been substituted.",
    );

    return { sessionRef, attemptId: accepted.attemptId, reply: lines.join("\n") };
  }
}
