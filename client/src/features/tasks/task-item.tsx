"use client";

import { ChevronRight } from "lucide-react";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { StatusBadge, toneSurface } from "@/components/status-badge";
import { statusTone } from "@/features/factory/format";
import { displayStatus, taskLabel } from "@/features/factory/tasks";
import type { ControlTask } from "@/lib/contracts";
import { cn } from "@/lib/utils";

/** A task row that opens the task drawer. Used by the overview lists. */
export function TaskItem(props: {
  task: ControlTask;
  icon: React.ComponentType<{ className?: string }>;
  description: string;
  onSelect: () => void;
}) {
  const status = displayStatus(props.task);

  return (
    <Item
      size="sm"
      className="cursor-pointer text-left hover:bg-muted/60 focus-visible:bg-muted/60"
      render={
        <button
          type="button"
          aria-label={`${taskLabel(props.task)} ${props.task.title}`}
          onClick={props.onSelect}
        />
      }
    >
      <ItemMedia className={cn("size-9", toneSurface[statusTone(status)])}>
        <props.icon className="size-4" />
      </ItemMedia>
      <ItemContent className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-[11px] text-muted-foreground">
            {taskLabel(props.task)}
          </span>
          <StatusBadge status={status} />
        </div>
        <ItemTitle className="w-full truncate text-[13px]">{props.task.title}</ItemTitle>
        <ItemDescription>{props.description}</ItemDescription>
      </ItemContent>
      <ItemActions>
        <ChevronRight className="size-4 text-muted-foreground transition-transform group-hover/item:translate-x-0.5" />
      </ItemActions>
    </Item>
  );
}
