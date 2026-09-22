export type QaMode = "frontend" | "backend" | "full";

export function qaModeForTask(): QaMode {
  return "full";
}
