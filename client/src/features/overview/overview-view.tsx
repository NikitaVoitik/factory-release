"use client";

import Link from "next/link";
import {
  AlertTriangle,
  ArrowUpRight,
  Bot,
  CheckCircle2,
  ChevronRight,
  FileCheck2,
  RefreshCw,
} from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemSeparator,
  ItemTitle,
} from "@/components/ui/item";
import { InlineEmpty, SectionCard } from "@/components/section-card";
import { StatusDot } from "@/components/status-badge";
import { ConsoleState } from "@/features/factory/console-state";
import { useFactory } from "@/features/factory/factory-provider";
import { relativeTime } from "@/features/factory/format";
import { isActive, needsAttention } from "@/features/factory/tasks";
import { TaskItem } from "@/features/tasks/task-item";
import { TaskTable } from "@/features/tasks/task-table";
import type { ControlSnapshot, ControlTask } from "@/lib/contracts";
import { MetricCards } from "./metric-cards";
import { RuntimeCard } from "./runtime-card";

function attentionReason(task: ControlTask) {
  if (task.latestAttempt?.quarantined) {
    return "External result needs reconciliation";
  }

  return task.reportOutcome === "blocked"
    ? "QA could not complete its verification"
    : "Review the latest result and handoff";
}

function TaskList(props: {
  tasks: ControlTask[];
  icon: (task: ControlTask) => React.ComponentType<{ className?: string }>;
  description: (task: ControlTask) => string;
  onSelect: (id: string) => void;
}) {
  return (
    <ItemGroup>
      {props.tasks.map((task, index) => (
        <div key={task.id}>
          {index > 0 && <ItemSeparator className="my-0" />}
          <TaskItem
            task={task}
            icon={props.icon(task)}
            description={props.description(task)}
            onSelect={() => props.onSelect(task.id)}
          />
        </div>
      ))}
    </ItemGroup>
  );
}

function TextLink(props: { href: string; children: React.ReactNode }) {
  return (
    <Link href={props.href} className={buttonVariants({ variant: "ghost", size: "sm" })}>
      {props.children}
      <ChevronRight data-icon="inline-end" />
    </Link>
  );
}

function AgentRolesCard(props: { agents: ControlSnapshot["agents"] }) {
  return (
    <SectionCard
      title="Agent roles"
      action={
        <Link
          href="/agents"
          aria-label="View agents"
          className={buttonVariants({ variant: "ghost", size: "icon-sm" })}
        >
          <ArrowUpRight />
        </Link>
      }
    >
      <ItemGroup>
        {props.agents.slice(0, 3).map((agent) => (
          <Item key={agent.name} size="sm">
            <ItemMedia className="size-8 bg-muted text-muted-foreground">
              <Bot className="size-4" />
            </ItemMedia>
            <ItemContent>
              <ItemTitle>{agent.label}</ItemTitle>
              <ItemDescription className="font-mono text-[11px]">
                {agent.model ?? (agent.available ? "Provider default" : "Not configured")}
              </ItemDescription>
            </ItemContent>
            <ItemActions>
              <StatusDot online={agent.available} />
            </ItemActions>
          </Item>
        ))}
      </ItemGroup>
    </SectionCard>
  );
}

function EvidenceCard(props: { enabled: boolean }) {
  const { busy, runAction } = useFactory();

  return (
    <Card className="bg-muted/50">
      <CardHeader>
        <FileCheck2 className="mb-1 size-5 text-muted-foreground" />
        <CardTitle>Evidence is the sign-off</CardTitle>
        <CardDescription>
          A completed report shows what was tested, the exact revision, verified artifacts and
          delivery status.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <Button
          variant="outline"
          size="sm"
          disabled={!props.enabled || busy}
          onClick={() => {
            void runAction({ action: "sync-evidence" });
          }}
        >
          <RefreshCw data-icon="inline-start" />
          Retry pending delivery
        </Button>
      </CardContent>
    </Card>
  );
}

export function OverviewView() {
  return <ConsoleState>{(snapshot) => <Overview snapshot={snapshot} />}</ConsoleState>;
}

function Overview(props: { snapshot: ControlSnapshot }) {
  const { openTask } = useFactory(),
    tasks = props.snapshot.tasks,
    active = tasks.filter(isActive),
    attention = tasks.filter(needsAttention);

  return (
    <div className="flex flex-col gap-4">
      <MetricCards counts={props.snapshot.counts} />
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_18rem] 2xl:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="flex min-w-0 flex-col gap-4">
          <SectionCard
            title="In progress"
            count={active.length}
            description="Current implementation and QA attempts"
            action={<TextLink href="/tasks">All tasks</TextLink>}
          >
            {active.length ? (
              <TaskList
                tasks={active}
                icon={(task) => (task.state === "in_qa" ? FileCheck2 : Bot)}
                description={(task) =>
                  (task.pullRequests[0]?.repository ?? "Workspace") +
                  (task.latestAttempt
                    ? " · Started " + relativeTime(task.latestAttempt.startedAt)
                    : "")
                }
                onSelect={openTask}
              />
            ) : (
              <InlineEmpty
                icon={CheckCircle2}
                title="No active attempts"
                description="The queue will start new work as capacity becomes available."
              />
            )}
          </SectionCard>
          <SectionCard
            title="Needs attention"
            count={attention.length}
            description="Inspect the saved result before taking the next step"
          >
            {attention.length ? (
              <TaskList
                tasks={attention.slice(0, 5)}
                icon={() => AlertTriangle}
                description={attentionReason}
                onSelect={openTask}
              />
            ) : (
              <InlineEmpty icon={CheckCircle2} title="No tasks need your attention" />
            )}
          </SectionCard>
          <SectionCard
            title="Recent work"
            description="The latest task changes across the workspace"
            action={<TextLink href="/tasks">View queue</TextLink>}
          >
            <TaskTable tasks={tasks.slice(0, 5)} onSelect={openTask} />
          </SectionCard>
        </div>
        <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-1">
          <RuntimeCard snapshot={props.snapshot} />
          <AgentRolesCard agents={props.snapshot.agents} />
          <EvidenceCard enabled={props.snapshot.capabilities.syncEvidence} />
        </div>
      </div>
    </div>
  );
}
