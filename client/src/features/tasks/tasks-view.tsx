"use client";

import { useState } from "react";
import { Search } from "lucide-react";
import { Card, CardFooter, CardHeader } from "@/components/ui/card";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { InlineEmpty } from "@/components/section-card";
import { ConsoleState } from "@/features/factory/console-state";
import { useFactory } from "@/features/factory/factory-provider";
import { filterTasks, taskFilters, type TaskFilter } from "@/features/factory/tasks";
import type { ControlSnapshot } from "@/lib/contracts";
import { TaskTable } from "./task-table";

export function TasksView() {
  return <ConsoleState>{(snapshot) => <Tasks snapshot={snapshot} />}</ConsoleState>;
}

function Tasks(props: { snapshot: ControlSnapshot }) {
  const { openTask } = useFactory(),
    [search, setSearch] = useState(""),
    [filter, setFilter] = useState<TaskFilter>("all");

  const tasks = props.snapshot.tasks,
    visible = filterTasks(tasks, search, filter);

  return (
    <Card className="gap-0 py-0">
      <CardHeader className="flex flex-wrap items-center gap-2 border-b py-3">
        <InputGroup className="w-full sm:max-w-sm">
          <InputGroupAddon>
            <Search />
          </InputGroupAddon>
          <InputGroupInput
            placeholder="Search tasks, IDs or repositories"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </InputGroup>
        <Select
          items={taskFilters}
          value={filter}
          onValueChange={(value) => setFilter(value ?? "all")}
        >
          <SelectTrigger aria-label="Filter task status" className="w-40">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {taskFilters.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <span className="ml-auto text-xs text-muted-foreground tabular-nums">
          {visible.length} tasks
        </span>
      </CardHeader>
      {visible.length ? (
        <TaskTable tasks={visible} onSelect={openTask} />
      ) : (
        <InlineEmpty
          icon={Search}
          title="No matching tasks"
          description="Try another search or status filter."
        />
      )}
      <CardFooter className="text-muted-foreground">
        Showing the {tasks.length} most recently updated tasks of {props.snapshot.totalTasks}.
        Changes refresh every 15 seconds.
      </CardFooter>
    </Card>
  );
}
