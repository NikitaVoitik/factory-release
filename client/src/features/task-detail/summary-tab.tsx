"use client";

import { useState } from "react";
import { AlertTriangle, Clock3, RefreshCw } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { Spinner } from "@/components/ui/spinner";
import { InlineEmpty } from "@/components/section-card";
import { StatusBadge } from "@/components/status-badge";
import { useFactory } from "@/features/factory/factory-provider";
import { relativeTime } from "@/features/factory/format";
import type { ControlDetail } from "@/lib/contracts";
import { FactList, SectionTitle } from "./detail-parts";

export function SummaryTab(props: { detail: ControlDetail }) {
  const { task, attempts, reports } = props.detail,
    latest = reports[0];

  return (
    <div className="flex flex-col gap-5">
      <FactList
        facts={[
          ["Source", task.source === "notion" ? "Notion" : task.source],
          ["Updated", relativeTime(task.updatedAt)],
          ["Task version", String(task.version)],
          ["Attempts", String(attempts.length)],
        ]}
      />
      {task.latestAttempt?.quarantined && (
        <Alert className="border-warning/30 bg-warning/10 text-warning">
          <AlertTriangle />
          <AlertTitle>This attempt needs operator reconciliation</AlertTitle>
          <AlertDescription className="text-current/80">
            {task.latestAttempt.quarantineReason?.replaceAll("_", " ") ??
              "Factory cannot confirm the external result. This is separate from a product test failure."}
          </AlertDescription>
        </Alert>
      )}
      <Separator />
      <section className="flex flex-col gap-3">
        <SectionTitle>Latest result</SectionTitle>
        {latest ? (
          <div className="flex flex-col items-start gap-2">
            <StatusBadge status={latest.outcome} />
            <p className="leading-relaxed">{latest.summary}</p>
            {latest.blockingReason && (
              <p className="leading-relaxed text-muted-foreground">{latest.blockingReason}</p>
            )}
          </div>
        ) : (
          <InlineEmpty
            icon={Clock3}
            title="No completed QA report yet"
            description="A running agent’s reply is not a QA sign-off."
          />
        )}
      </section>
      <section className="flex flex-col gap-3">
        <SectionTitle>Handoff</SectionTitle>
        <p className="leading-relaxed text-muted-foreground">
          QA requests follow the task’s Notion status. Use Prepped to test the linked candidate
          locally, or In QA to test staging.
        </p>
        {task.canRetrySoftware && (
          <RetryAttempt kind="software" taskId={task.id} expectedVersion={task.version} />
        )}
        {task.canRetryQa && (
          <RetryAttempt kind="qa" taskId={task.id} expectedVersion={task.version} />
        )}
      </section>
    </div>
  );
}

function RetryAttempt(props: { kind: "software" | "qa"; taskId: string; expectedVersion: number }) {
  const { busy, runAction } = useFactory(),
    [open, setOpen] = useState(false),
    qa = props.kind === "qa";

  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogTrigger render={<Button variant="outline" className="self-start" />}>
        <RefreshCw data-icon="inline-start" />
        {qa ? "Retry QA" : "Retry implementation"}
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {qa ? "Replay the original QA trigger?" : "Queue a new implementation attempt?"}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {qa
              ? "Factory will queue QA again with the same trigger and task inputs, keeping its original local or staging target. Previous results will be preserved."
              : "Factory may publish changes to the linked task branch."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            disabled={busy}
            onClick={() => {
              void runAction({
                action: qa ? "retry-qa" : "retry-software",
                taskId: props.taskId,
                expectedVersion: props.expectedVersion,
              }).then((ok) => ok && setOpen(false));
            }}
          >
            {busy && <Spinner data-icon="inline-start" />}
            {qa ? "Confirm QA retry" : "Confirm retry"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
