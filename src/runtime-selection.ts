import * as v from "valibot";

export const RUNTIME_TARGETS = ["local", "staging"] as const;

export const RUNTIME_SELECTION_SCHEMA = v.object({
  client: v.picklist(RUNTIME_TARGETS),
  backend: v.picklist(RUNTIME_TARGETS),
});

export type RuntimeTarget = (typeof RUNTIME_TARGETS)[number];

export interface RuntimeSelection {
  readonly client: RuntimeTarget;
  readonly backend: RuntimeTarget;
}

export function parseRuntimeSelection(
  client: string | undefined,
  backend: string | undefined,
): RuntimeSelection {
  return Object.freeze(
    v.parse(RUNTIME_SELECTION_SCHEMA, {
      client: client ?? "local",
      backend: backend ?? "local",
    }),
  );
}
