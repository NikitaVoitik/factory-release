import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { S3Client } from "@aws-sdk/client-s3";
import { config as loadDotenv } from "dotenv";
import {
  ConversationTurnCoordinator,
  createConversationCoordinatorServer,
} from "./conversation-turn-coordinator.ts";
import { createCoordinatorServer } from "./coordinator-server.ts";
import { createWorkerHttpsServer } from "./worker-https-server.ts";
import {
  failActiveAttemptOnWorkerExit,
  LocalDispatcher,
  type WorkerHandle,
  type WorkerLauncher,
} from "../dispatcher/local-dispatcher.ts";
import {
  quarantineWorkOrderOnWorkerExit,
  WorkOrderDispatcher,
} from "../dispatcher/work-order-dispatcher.ts";
import { LocalQaProcessLauncher } from "../dispatcher/local-qa-process-launcher.ts";
import { LocalSoftwareProcessLauncher } from "../dispatcher/local-software-process-launcher.ts";
import { NotionApiTaskSource } from "../notion/notion-task-source.ts";
import { openFactoryDatabase } from "../persistence/database.ts";
import { ConversationStore } from "../persistence/conversation-store.ts";
import { TaskStore } from "../persistence/task-store.ts";
import { parseRuntimeSelection } from "../runtime-selection.ts";
import { CoordinatorRunner } from "../coordinator/coordinator-runner.ts";
import { createDeploymentControlServer, DeploymentDrain } from "../coordinator/deployment-drain.ts";
import { createNotionPollingConfig } from "../config-values.ts";
import { S3SessionStore } from "../conversation/s3-session-store.ts";

loadDotenv({ quiet: true });

class UnsupportedWorkerLauncher implements WorkerLauncher {
  private readonly workType: string;

  constructor(workType: string) {
    this.workType = workType;
  }

  async launch(): Promise<WorkerHandle> {
    throw new Error(`Local ${this.workType} worker is not configured`);
  }

  activeWorkerCount(): number {
    return 0;
  }
}

const databasePath = process.env.FACTORY_DATABASE_PATH ?? "factory.sqlite";

const host = process.env.FACTORY_HOST ?? "127.0.0.1";

const port = Number(process.env.FACTORY_PORT ?? "3210");

if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error("FACTORY_PORT must be an integer from 1 through 65535");
}

const deploymentPort = process.env.FACTORY_DEPLOY_PORT
  ? Number(process.env.FACTORY_DEPLOY_PORT)
  : undefined;

if (
  deploymentPort !== undefined &&
  (!Number.isInteger(deploymentPort) ||
    deploymentPort < 1 ||
    deploymentPort > 65_535 ||
    deploymentPort === port)
) {
  throw new Error("FACTORY_DEPLOY_PORT must be a distinct integer from 1 through 65535");
}

const workerHttpsPortValue = process.env.FACTORY_WORKER_HTTPS_PORT;

const workerHttpsPort =
  workerHttpsPortValue === undefined ? undefined : Number(workerHttpsPortValue);

const workerTlsCertPath = process.env.FACTORY_WORKER_TLS_CERT_PATH;

const workerTlsKeyPath = process.env.FACTORY_WORKER_TLS_KEY_PATH;

// A Docker bridge has its own network namespace: the host's private IP cannot
// be bound inside it. Explicitly bind all container interfaces only when the
// host publishes this port on its private interface (and restricts ingress).
const workerHttpsHost = process.env.FACTORY_WORKER_HTTPS_HOST ?? "127.0.0.1";

if (workerHttpsHost !== "127.0.0.1" && workerHttpsHost !== "0.0.0.0") {
  throw new Error("FACTORY_WORKER_HTTPS_HOST must be 127.0.0.1 or 0.0.0.0");
}

if (workerHttpsHost === "0.0.0.0" && workerHttpsPort === undefined) {
  throw new Error("FACTORY_WORKER_HTTPS_HOST=0.0.0.0 requires worker HTTPS");
}

if (
  workerHttpsPort !== undefined &&
  (!Number.isInteger(workerHttpsPort) ||
    workerHttpsPort < 1 ||
    workerHttpsPort > 65_535 ||
    workerHttpsPort === port ||
    workerHttpsPort === deploymentPort)
) {
  throw new Error("FACTORY_WORKER_HTTPS_PORT must be a distinct integer from 1 through 65535");
}

if (
  (workerHttpsPort === undefined && (workerTlsCertPath || workerTlsKeyPath)) ||
  (workerHttpsPort !== undefined && (!workerTlsCertPath || !workerTlsKeyPath))
) {
  throw new Error("Worker HTTPS requires a port and both TLS certificate and key paths");
}

const workerTransport = process.env.FACTORY_WORKER_TRANSPORT ?? "local";

if (workerTransport !== "local" && workerTransport !== "work-order") {
  throw new Error("FACTORY_WORKER_TRANSPORT must be local or work-order");
}

const workerUrlValue = process.env.FACTORY_WORKER_URL;

if (workerTransport === "local" && workerUrlValue) {
  throw new Error("FACTORY_WORKER_URL requires FACTORY_WORKER_TRANSPORT=work-order");
}

if (workerTransport === "work-order" && (!workerHttpsPort || !workerUrlValue)) {
  throw new Error("Work-order transport requires worker HTTPS and FACTORY_WORKER_URL");
}

let workOrderUrl: string | undefined;

if (workerUrlValue) {
  let url: URL;

  try {
    url = new URL(workerUrlValue);
  } catch {
    throw new Error("FACTORY_WORKER_URL must be an HTTPS origin with a hostname");
  }

  if (
    url.protocol !== "https:" ||
    !url.hostname ||
    url.hostname === "0.0.0.0" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error("FACTORY_WORKER_URL must be an HTTPS origin with a hostname");
  }

  workOrderUrl = url.origin;
}

if (workOrderUrl && process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
  throw new Error("Work-order transport requires TLS certificate verification");
}

const database = openFactoryDatabase(databasePath);

const store = new TaskStore(database);

const coordinatorUrl =
  workOrderUrl ?? process.env.FACTORY_COORDINATOR_URL ?? `http://127.0.0.1:${port}`;

const softwareAgentExecutable = process.env.FACTORY_SOFTWARE_AGENT_EXECUTABLE;

const softwareWorkspaceRoot = process.env.FACTORY_SOFTWARE_WORKSPACE_ROOT;

const qaAgentExecutable = process.env.FACTORY_QA_AGENT_EXECUTABLE;

const qaWorkspaceRoot = process.env.FACTORY_QA_WORKSPACE_ROOT;

const qaRuntimeSelection = parseRuntimeSelection(
  process.env.FACTORY_QA_CLIENT_TARGET,
  process.env.FACTORY_QA_BACKEND_TARGET,
);

const notionConfig = createNotionPollingConfig();

const notion = notionConfig.token
  ? new NotionApiTaskSource(notionConfig.token, fetch, undefined, notionConfig.dataSourceId)
  : undefined;

const softwareLauncher =
  softwareWorkspaceRoot || softwareAgentExecutable
    ? new LocalSoftwareProcessLauncher(
        process.execPath,
        [fileURLToPath(new URL("../worker/software-worker-main.ts", import.meta.url))],
        coordinatorUrl,
        process.env,
        (_exit, request) => {
          if (workOrderUrl) {
            quarantineWorkOrderOnWorkerExit(store, request);
          } else {
            failActiveAttemptOnWorkerExit(store, request);
          }
        },
        process.env.FACTORY_SOFTWARE_LOG_ROOT ??
          process.env.FACTORY_QA_ARTIFACT_ROOT ??
          "artifacts",
        workOrderUrl,
      )
    : new UnsupportedWorkerLauncher("software");

const qaLauncher =
  qaWorkspaceRoot || qaAgentExecutable
    ? new LocalQaProcessLauncher(
        process.execPath,
        [fileURLToPath(new URL("../worker/qa-worker-main.ts", import.meta.url))],
        coordinatorUrl,
        qaRuntimeSelection,
        process.env,
        (_exit, request) => {
          if (workOrderUrl) {
            quarantineWorkOrderOnWorkerExit(store, request);
          } else {
            failActiveAttemptOnWorkerExit(store, request);
          }
        },
        workOrderUrl,
      )
    : new UnsupportedWorkerLauncher("QA");

const dispatcher =
  softwareWorkspaceRoot || softwareAgentExecutable || qaWorkspaceRoot || qaAgentExecutable
    ? workOrderUrl
      ? new WorkOrderDispatcher(store, softwareLauncher, qaLauncher)
      : new LocalDispatcher(store, softwareLauncher, qaLauncher)
    : undefined;

const bucket = process.env.FACTORY_AGENT_SESSION_BUCKET;

const region = process.env.FACTORY_AGENT_SESSION_REGION;

const sessionClient = bucket && region ? new S3Client({ region }) : undefined;

const turns =
  bucket && region && sessionClient
    ? new ConversationTurnCoordinator(
        new ConversationStore(database),
        new S3SessionStore(bucket, region, sessionClient),
      )
    : undefined;

const drain = new DeploymentDrain(
  database,
  dispatcher,
  () => softwareLauncher.activeWorkerCount() + qaLauncher.activeWorkerCount(),
);

const runner = dispatcher
  ? new CoordinatorRunner(
      store,
      drain,
      notion,
      console.error,
      1_000,
      notion,
      notionConfig.intervalMs,
    )
  : undefined;

const server = turns
  ? createConversationCoordinatorServer(
      store,
      turns,
      undefined,
      dispatcher ? drain : undefined,
      notion,
      () => runner?.wake(),
    )
  : createCoordinatorServer(store, undefined, dispatcher ? drain : undefined, notion, () =>
      runner?.wake(),
    );

const deploymentServer =
  deploymentPort === undefined
    ? undefined
    : createDeploymentControlServer(drain, () => runner?.wake());

const workerHttpsServer =
  workerHttpsPort !== undefined && workerTlsCertPath && workerTlsKeyPath
    ? createWorkerHttpsServer(
        store,
        {
          cert: readFileSync(workerTlsCertPath),
          key: readFileSync(workerTlsKeyPath),
        },
        () => runner?.wake(),
      )
    : undefined;

deploymentServer?.listen(deploymentPort, "127.0.0.1");

if (workerHttpsServer && workerHttpsPort !== undefined) {
  workerHttpsServer.listen(workerHttpsPort, workerHttpsHost, () => {
    process.stdout.write(
      `Factory worker HTTPS listening at https://${workerHttpsHost}:${workerHttpsPort}\n`,
    );
  });
}

server.listen(port, host, () => {
  process.stdout.write(`Factory coordinator listening at http://${host}:${port}\n`);
  runner?.start();
});

server.once("close", () => {
  runner?.stop();
  deploymentServer?.close();
  workerHttpsServer?.close();
  sessionClient?.destroy();
});
