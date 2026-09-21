import { describe, expect, it } from "vitest";
import { qaModeForTask } from "./qa-mode.ts";

describe("qaModeForTask", () => {
  it.each([
    { side: "Front", expected: "frontend" },
    { side: "Design", expected: "frontend" },
    { side: "Back", expected: "backend" },
    { side: "Parser", expected: "backend" },
    { side: "Product", expected: "full" },
    { side: null, expected: "full" },
  ] as const)("maps $side to $expected QA", ({ side, expected }) => {
    expect(qaModeForTask({ side })).toBe(expected);
  });
});
