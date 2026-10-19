"use client";

import { ExternalAnchor } from "@/components/external-anchor";
import { AlertTriangle, ExternalLink, GitPullRequest } from "lucide-react";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button, buttonVariants } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { StatusBadge } from "@/components/status-badge";
import { useFactory } from "@/features/factory/factory-provider";
import { safeLink } from "@/features/factory/format";
import { displayStatus } from "@/features/factory/tasks";
import { ActivityTab } from "./activity-tab";
import { EvidenceTab } from "./evidence-tab";
import { SummaryTab } from "./summary-tab";

export function TaskSheet() {
  const { selectedTaskId, detail, detailError, closeTask, reloadTask } = useFactory(),
    task = detail?.task;

  return (
    <Sheet
      open={selectedTaskId !== null}
      onOpenChange={(open) => {
        if (!open) {
          closeTask();
        }
      }}
    >
      <SheetContent className="w-full gap-0 data-[side=right]:sm:max-w-xl">
        <SheetHeader className="gap-2 border-b p-5 pr-12">
          <div className="flex items-center gap-2 font-mono text-[11px] text-muted-foreground">
            <span>{task?.externalId ?? "Task details"}</span>
            {task && <StatusBadge status={displayStatus(task)} />}
          </div>
          <SheetTitle className="text-lg leading-snug font-semibold">
            {task?.title ?? "Loading task"}
          </SheetTitle>
          <SheetDescription>
            {task
              ? "Attempts, evidence and the current handoff for this task."
              : "Fetching the latest Factory records."}
          </SheetDescription>
          {task && (safeLink(task.sourceUrl) || task.pullRequests.length > 0) && (
            <div className="flex flex-wrap gap-2 pt-1">
              {safeLink(task.sourceUrl) && (
                <ExternalAnchor
                  href={safeLink(task.sourceUrl)}
                  className={buttonVariants({ variant: "outline", size: "sm" })}
                >
                  Open task
                  <ExternalLink data-icon="inline-end" />
                </ExternalAnchor>
              )}
              {task.pullRequests.map((pr) => (
                <ExternalAnchor
                  key={pr.url}
                  href={safeLink(pr.url)}
                  className={buttonVariants({ variant: "outline", size: "sm" })}
                >
                  <GitPullRequest data-icon="inline-start" />
                  {pr.repository} #{pr.url.split("/").at(-1)}
                </ExternalAnchor>
              ))}
            </div>
          )}
        </SheetHeader>
        {detailError && (
          <div className="p-5">
            <Alert className="border-warning/30 bg-warning/10 text-warning">
              <AlertTriangle />
              <AlertTitle>Task details are unavailable</AlertTitle>
              <AlertDescription className="text-current/80">{detailError}</AlertDescription>
              <AlertAction>
                <Button variant="outline" size="sm" onClick={reloadTask}>
                  Try again
                </Button>
              </AlertAction>
            </Alert>
          </div>
        )}
        {!detail && !detailError && (
          <div className="flex flex-col gap-4 p-5">
            <Skeleton className="h-8 w-56" />
            <Skeleton className="h-24" />
            <Skeleton className="h-48" />
          </div>
        )}
        {detail && task && (
          <Tabs defaultValue="summary" className="min-h-0 flex-1 gap-0">
            <TabsList variant="line" className="mx-5 mt-3">
              <TabsTrigger value="summary">Summary</TabsTrigger>
              <TabsTrigger value="evidence">Evidence</TabsTrigger>
              <TabsTrigger value="activity">Activity</TabsTrigger>
            </TabsList>
            <ScrollArea className="min-h-0 flex-1">
              <TabsContent value="summary" className="p-5">
                <SummaryTab detail={detail} />
              </TabsContent>
              <TabsContent value="evidence" className="p-5">
                <EvidenceTab taskId={detail.task.id} reports={detail.reports} />
              </TabsContent>
              <TabsContent value="activity" className="p-5">
                <ActivityTab detail={detail} />
              </TabsContent>
            </ScrollArea>
          </Tabs>
        )}
      </SheetContent>
    </Sheet>
  );
}
