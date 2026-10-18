"use client";

import { Activity, Server, ShieldCheck } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { CardFooter } from "@/components/ui/card";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { SectionCard } from "@/components/section-card";
import { StatusBadge, StatusDot } from "@/components/status-badge";
import type { ControlSnapshot } from "@/lib/contracts";
import { cn } from "@/lib/utils";

export function RuntimeCard(props: { snapshot: ControlSnapshot }) {
  const { admission, workers } = props.snapshot;

  return (
    <SectionCard
      title="Runtime"
      action={<StatusDot online={!admission.draining} className="mt-1.5" />}
      contentClassName="flex flex-col gap-3 pt-4"
    >
      <div className="px-4">
        <Alert
          className={cn(
            admission.draining
              ? "border-warning/30 bg-warning/10 text-warning"
              : "border-success/30 bg-success/10 text-success",
          )}
        >
          <Activity />
          <AlertTitle>{admission.draining ? "Admission paused" : "Accepting new work"}</AlertTitle>
          <AlertDescription className="text-current/80">
            {admission.draining
              ? "Active work continues to completion"
              : "The coordinator is processing the queue"}
          </AlertDescription>
        </Alert>
      </div>
      <dl className="grid gap-2 px-4 text-xs">
        <div className="flex justify-between">
          <dt className="text-muted-foreground">Active conversations</dt>
          <dd className="font-medium tabular-nums">{admission.activeConversations}</dd>
        </div>
        <div className="flex justify-between">
          <dt className="text-muted-foreground">Active worker slots</dt>
          <dd className="font-medium tabular-nums">{admission.activeWorkers ?? "Unknown"}</dd>
        </div>
      </dl>
      <ItemGroup className="border-t">
        {workers.length ? (
          workers.map((worker) => (
            <Item key={worker.workerId} size="sm">
              <ItemMedia className="size-8 bg-muted text-muted-foreground">
                <Server className="size-4" />
              </ItemMedia>
              <ItemContent>
                <ItemTitle>QA {worker.workerId}</ItemTitle>
                <ItemDescription>Generation {worker.generation}</ItemDescription>
              </ItemContent>
              <ItemActions>
                <StatusBadge status={worker.state} />
              </ItemActions>
            </Item>
          ))
        ) : (
          <p className="px-4 py-3 text-xs text-muted-foreground">No reusable workers configured.</p>
        )}
      </ItemGroup>
      <CardFooter className="gap-2 text-muted-foreground">
        <ShieldCheck className="size-3.5" />
        Worker lifecycle is managed by Factory
      </CardFooter>
    </SectionCard>
  );
}
