import { fileURLToPath } from "node:url";
import { S3Client } from "@aws-sdk/client-s3";
import { config as loadDotenv } from "dotenv";
import {
  ConversationTurnCoordinator,
  createConversationCoordinatorServer,
} from "./conversation-turn-coordinator.ts";
import { createCoordinatorServer } from "./coordinator-server.ts";
import {
  failActiveAttemptOnWorkerExit,
  LocalDispatcher,
  type WorkerHandle,
  type WorkerLauncher,
} from "../dispatcher/local-dispatcher.ts";
import { LocalQaProcessLauncher } from "../dispatcher/local-qa-process-launcher.ts";
import { LocalSoftwareProcessLauncher } from "../dispatcher/local-software-process-launcher.ts";
import { NotionApiTaskSource } from "../notion/notion-task-source.ts";
import { openFactoryDatabase } from "../persistence/database.ts";
import { ConversationStore } from "../persistence/conversation-store.ts";
import { TaskStore } from "../persistence/task-store.ts";
import { parseRuntimeSelection } from "../runtime-selection.ts";
import { CoordinatorRunner } from "../coordinator/coordinator-runner.ts";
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
}

const databasePath = process.env.FACTORY_DATABASE_PATH ?? "factory.sqlite";

const host = process.env.FACTORY_HOST ?? "127.0.0.1";

const port = Number(process.env.FACTORY_PORT ?? "3210");

if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error("FACTORY_PORT must be an integer from 1 through 65535");
}

const database = openFactoryDatabase(databasePath);

const store = new TaskStore(database);

const coordinatorUrl = process.env.FACTORY_COORDINATOR_URL ?? `http://127.0.0.1:${port}`;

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

const dispatcher =
  softwareWorkspaceRoot || softwareAgentExecutable || qaWorkspaceRoot || qaAgentExecutable
    ? new LocalDispatcher(
        store,
        softwareWorkspaceRoot || softwareAgentExecutable
          ? new LocalSoftwareProcessLauncher(
              process.execPath,
              [fileURLToPath(new URL("../worker/software-worker-main.ts", import.meta.url))],
              coordinatorUrl,
              process.env,
              (_exit, request) => {
                failActiveAttemptOnWorkerExit(store, request);
              },
              process.env.FACTORY_SOFTWARE_LOG_ROOT ??
                process.env.FACTORY_QA_ARTIFACT_ROOT ??
                "artifacts",
            )
          : new UnsupportedWorkerLauncher("software"),
        qaWorkspaceRoot || qaAgentExecutable
          ? new LocalQaProcessLauncher(
              process.execPath,
              [fileURLToPath(new URL("../worker/qa-worker-main.ts", import.meta.url))],
              coordinatorUrl,
              qaRuntimeSelection,
              process.env,
              (_exit, request) => {
                failActiveAttemptOnWorkerExit(store, request);
              },
            )
          : new UnsupportedWorkerLauncher("QA"),
      )
    : undefined;

const runner = dispatcher
  ? new CoordinatorRunner(
      store,
      dispatcher,
      notion,
      console.error,
      1_000,
      notion,
      notionConfig.intervalMs,
    )
  : undefined;

const bucket = process.env.FACTORY_AGENT_SESSION_BUCKET;

const region = process.env.FACTORY_AGENT_SESSION_REGION;

const sessionClient = bucket && region ? new S3Client({ region }) : undefined;

const server =
  bucket && region && sessionClient
    ? createConversationCoordinatorServer(
        store,
        new ConversationTurnCoordinator(
          new ConversationStore(database),
          new S3SessionStore(bucket, region, sessionClient),
        ),
        undefined,
        dispatcher,
        notion,
        () => runner?.wake(),
      )
    : createCoordinatorServer(store, undefined, dispatcher, notion, () => runner?.wake());

server.listen(port, host, () => {
  process.stdout.write(`Factory coordinator listening at http://${host}:${port}\n`);
  runner?.start();
});

server.once("close", () => {
  runner?.stop();
  sessionClient?.destroy();
});
