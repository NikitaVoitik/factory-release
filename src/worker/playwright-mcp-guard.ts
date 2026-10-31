/**
 * Keeps the QA browser server alive when code QA runs through
 * browser_run_code_unsafe throws from a callback it registered, such as
 * page.on("websocket"). Playwright catches errors in the snippet's own promise
 * chain, but a throw inside an event handler reaches Node as an uncaught
 * exception and exits the server, failing every later browser call in the run.
 */
import { types } from "node:util";
import vm from "node:vm";
import * as v from "valibot";

// Newer Playwright exposes these to snippets; 1.64.0-alpha passes only `page`.
const SNIPPET_GLOBALS = [
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "setImmediate",
  "clearImmediate",
  "queueMicrotask",
  "URL",
  "URLSearchParams",
  "TextEncoder",
  "TextDecoder",
  "AbortController",
  "AbortSignal",
  "fetch",
  "Headers",
  "Request",
  "Response",
  "FormData",
  "Blob",
  "Buffer",
  "crypto",
  "atob",
  "btoa",
  "structuredClone",
  "console",
] as const;

// vm.runInContext's default file name, so every frame of QA's snippet carries it.
const SNIPPET_FRAME = "evalmachine.<anonymous>";

// The ManualPromise that settles one browser_run_code_unsafe call. Kept as the
// original object, because its methods read their state through `this`.
const PENDING_RUN_SHAPE = v.looseObject({ isDone: v.function(), reject: v.function() });

type PendingRun = v.InferOutput<typeof PENDING_RUN_SHAPE>;

// The context Playwright builds for one call: the page and that promise.
const SNIPPET_CONTEXT_SHAPE = v.looseObject({
  page: v.looseObject({}),
  __end__: v.custom<PendingRun>((input) => v.is(PENDING_RUN_SHAPE, input)),
});

const SNIPPET_CONTEXT_SCHEMA = v.custom<v.InferOutput<typeof SNIPPET_CONTEXT_SHAPE> & vm.Context>(
  (input) => v.is(SNIPPET_CONTEXT_SHAPE, input),
);

type Log = (message: string) => void;

type ContextArguments = Parameters<typeof vm.createContext>;

/** Patch vm and process before Playwright MCP loads. Call once per process. */
export function guardQaBrowserCode(log: Log = (message) => process.stderr.write(message)) {
  const runs = new Set<PendingRun>();
  const createContext = vm.createContext.bind(vm);

  function guardedCreateContext(...args: ContextArguments): vm.Context {
    const snippet = v.safeParse(SNIPPET_CONTEXT_SCHEMA, args[0]);

    if (snippet.success) {
      const context = snippet.output;

      for (const name of SNIPPET_GLOBALS) {
        if (!(name in context)) {
          context[name] = globalThis[name];
        }
      }

      const { __end__: run } = context;
      runs.add(run);
    }

    return createContext(...args);
  }

  Reflect.set(vm, "createContext", guardedCreateContext);

  process.on("uncaughtException", (error) => {
    // Errors made inside the snippet's context are not instances of this realm's Error.
    const stack = types.isNativeError(error) ? (error.stack ?? String(error)) : String(error);

    if (!stack.includes(SNIPPET_FRAME)) {
      log(`${stack}\n`);
      process.exit(1);
    }

    log(
      `browser_run_code_unsafe code threw from a callback; the browser server keeps running.\n${stack}\n`,
    );

    for (const run of runs) {
      if (run.isDone() !== true) {
        run.reject(error);
      }

      runs.delete(run);
    }
  });
}
