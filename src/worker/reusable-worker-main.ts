import { WorkerBootstrapMailbox } from "./ssm-bootstrap.ts";
import { ReusableWorkerFailure } from "./reusable-worker.ts";
import { runWarmQaWorker } from "./warm-qa-worker.ts";

const mailbox = new WorkerBootstrapMailbox({});

try {
  await runWarmQaWorker({
    workerId: process.env.FACTORY_REUSABLE_WORKER_ID ?? "",
    coordinatorOrigin: process.env.FACTORY_WORKER_HTTPS_ORIGIN ?? "",
    mailbox,
  });
} catch (error) {
  // SSM/HTTP/worker exceptions can carry bearer tokens, snapshot contents or
  // credentials. Report only a fixed, nonsecret failure.
  console.error(
    error instanceof ReusableWorkerFailure
      ? error.message
      : "Reusable worker boot or execution failed",
  );
  process.exitCode = 1;
} finally {
  mailbox.destroy();
}
