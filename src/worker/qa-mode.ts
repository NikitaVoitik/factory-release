import type { Task } from "../task.ts";

export type QaMode = "frontend" | "backend" | "full";

export function qaModeForTask(task: Pick<Task, "side">): QaMode {
  switch (task.side) {
    case "Front":
    case "Design":
      return "frontend";
    case "Back":
    case "Parser":
      return "backend";
    case "Product":
    case null:
      return "full";
  }

  return "full";
}
