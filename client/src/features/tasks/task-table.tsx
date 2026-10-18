"use client";

import { ChevronRight, GitPullRequest } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { StatusBadge } from "@/components/status-badge";
import { relativeTime } from "@/features/factory/format";
import { displayStatus, taskLabel } from "@/features/factory/tasks";
import type { ControlTask } from "@/lib/contracts";

const headClass = "font-mono text-[11px] tracking-wider text-muted-foreground uppercase";

export function TaskTable(props: { tasks: ControlTask[]; onSelect: (id: string) => void }) {
  return (
    <Table>
      <TableHeader className="bg-muted/60">
        <TableRow>
          <TableHead className={`${headClass} pl-4`}>Task</TableHead>
          <TableHead className={headClass}>Status</TableHead>
          <TableHead className={`${headClass} hidden md:table-cell`}>Repository</TableHead>
          <TableHead className={`${headClass} hidden sm:table-cell`}>Updated</TableHead>
          <TableHead className="w-10">
            <span className="sr-only">Details</span>
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {props.tasks.map((task) => (
          <TableRow key={task.id}>
            <TableCell className="max-w-0 min-w-48 pl-4 whitespace-normal md:max-w-none">
              <button
                type="button"
                aria-label={`${taskLabel(task)} ${task.title}`}
                className="flex flex-col items-start gap-0.5 text-left outline-none hover:text-primary focus-visible:ring-1 focus-visible:ring-ring"
                onClick={() => props.onSelect(task.id)}
              >
                <span className="font-mono text-[11px] text-muted-foreground">
                  {taskLabel(task)}
                </span>
                <span className="line-clamp-2 font-medium">{task.title}</span>
              </button>
            </TableCell>
            <TableCell>
              <StatusBadge status={displayStatus(task)} />
            </TableCell>
            <TableCell className="hidden text-muted-foreground md:table-cell">
              <span className="inline-flex items-center gap-1.5">
                <GitPullRequest className="size-3.5" />
                {task.pullRequests[0]?.repository ?? "—"}
              </span>
            </TableCell>
            <TableCell className="hidden text-muted-foreground sm:table-cell">
              {relativeTime(task.updatedAt)}
            </TableCell>
            <TableCell className="pr-3 text-right">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`Inspect ${task.externalId ?? task.title}`}
                onClick={() => props.onSelect(task.id)}
              >
                <ChevronRight />
              </Button>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
