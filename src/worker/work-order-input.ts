import * as v from "valibot";
import { WORKER_LAUNCH_REQUEST_SCHEMA } from "../dispatcher/local-software-process-launcher.ts";

export const WORK_ORDER_BOOTSTRAP_SCHEMA = v.object({
  locator: v.pipe(v.string(), v.url()),
  authorization: v.object({ bearerToken: v.pipe(v.string(), v.nonEmpty()) }),
});

export type WorkOrderBootstrap = v.InferOutput<typeof WORK_ORDER_BOOTSTRAP_SCHEMA>;

export async function fetchWorkOrder(input: WorkOrderBootstrap) {
  const url = new URL(input.locator);

  if (url.protocol !== "https:" || !/^\/work-orders\/[^/]+$/u.test(url.pathname)) {
    throw new Error("Invalid HTTPS work-order locator");
  }

  const response = await fetch(url, {
    headers: { authorization: `Bearer ${input.authorization.bearerToken}` },
  });

  if (!response.ok) {
    throw new Error(`Work-order request rejected with status ${response.status}`);
  }

  const request = v.parse(WORKER_LAUNCH_REQUEST_SCHEMA, await response.json());

  if (request.attemptId !== decodeURIComponent(url.pathname.slice("/work-orders/".length))) {
    throw new Error("Work-order locator and snapshot attempt do not match");
  }

  // Result callbacks are siblings of /work-orders, not children of it.
  return { request, base: url.origin };
}
