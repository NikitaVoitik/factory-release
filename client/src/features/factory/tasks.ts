import type { ControlTask } from "@/lib/contracts";

export type TaskFilter = "all" | "active" | "queued" | "attention" | "passed";

export const taskFilters: { value: TaskFilter; label: string }[] = [
  { value: "all", label: "All statuses" },
  { value: "active", label: "Active" },
  { value: "queued", label: "Queued" },
  { value: "attention", label: "Needs attention" },
  { value: "passed", label: "Passed" },
];

export function isActive(task: ControlTask) {
  return !task.latestAttempt?.quarantined && ["implementing", "in_qa"].includes(task.state);
}

export function needsAttention(task: ControlTask) {
  return Boolean(task.latestAttempt?.quarantined) || ["blocked", "qa_failed"].includes(task.state);
}

export function displayStatus(task: ControlTask) {
  return task.latestAttempt?.quarantined ? "quarantined" : task.state;
}

export function taskLabel(task: ControlTask) {
  return task.externalId ?? task.id.slice(0, 8);
}

export function filterTasks(tasks: ControlTask[], search: string, filter: TaskFilter) {
  const query = search.toLowerCase();

  return tasks.filter((task) => {
    const matches =
      `${task.externalId ?? ""} ${task.title} ${task.pullRequests.map((pr) => pr.repository).join(" ")}`
        .toLowerCase()
        .includes(query);

    return (
      matches &&
      (filter === "all" ||
        (filter === "active" && isActive(task)) ||
        (filter === "attention" && needsAttention(task)) ||
        (filter === "queued" && ["software_queued", "qa_queued"].includes(task.state)) ||
        (filter === "passed" && task.state === "qa_passed"))
    );
  });
}
