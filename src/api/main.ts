import { readFileSync } from "node:fs";
import { createServer } from "node:http";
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
import { NotionQaEvidenceDelivery } from "../notion/qa-evidence-delivery.ts";
import { createQaEvidencePageConfig } from "../worker/qa-evidence-link.ts";
import { openFactoryDatabase } from "../persistence/database.ts";
import { ConversationStore } from "../persistence/conversation-store.ts";
import { CloudConversationStore } from "../persistence/cloud-conversation-store.ts";
import { TaskStore } from "../persistence/task-store.ts";
import { parseRuntimeSelection } from "../runtime-selection.ts";
import { CoordinatorRunner } from "../coordinator/coordinator-runner.ts";
import { WarmQaCoordinator } from "../coordinator/warm-qa-coordinator.ts";
import { createDeploymentControlServer, DeploymentDrain } from "../coordinator/deployment-drain.ts";
import { createNotionPollingConfig, createQaWorkerConfig } from "../config-values.ts";
import { S3SessionStore } from "../conversation/s3-session-store.ts";
import { S3QaEvidenceVerifier } from "../worker/qa-evidence-verifier.ts";
import { CodexCloudDispatcher } from "../dispatcher/codex-cloud-dispatcher.ts";
import { Ec2WorkerControlPlane } from "../dispatcher/ec2-worker-control-plane.ts";
import { WorkerBootstrapMailbox } from "../worker/ssm-bootstrap.ts";
import { requireReusableWorkerId } from "../reusable-worker-id.ts";
import { LocalConversationRunner } from "../worker/local-conversation-runner.ts";
import { CloudConversationRunner } from "../worker/cloud-conversation-runner.ts";
import { createSlackConfig } from "../slack/config.ts";
import { SlackClient } from "../slack/slack-client.ts";
import { SlackMembership } from "../slack/membership.ts";
import { SlackSocketMode } from "../slack/socket-mode.ts";
import { JevSelector } from "../slack/jev-selector.ts";
import { SlackThreadStore } from "../slack/thread-store.ts";
import { SlackThreadRouter } from "../slack/thread-router.ts";
import { QaTurnWorkflow } from "../worker/qa-turn-workflow.ts";
import { AgentTurnRunner } from "../worker/agent-turn-runner.ts";
import { SlackTurnExecutor } from "../slack/turn-executor.ts";
import { SlackTurnStatus } from "../slack/turn-status.ts";
import { createControlPlaneHandler } from "../control-plane/handler.ts";
import { QaEvidenceFiles } from "../control-plane/evidence.ts";
import { controlAgents } from "../control-plane/agents.ts";

loadDotenv({ quiet: true });

const slackConfig = createSlackConfig();

const executionMode = process.env.FACTORY_EXECUTION_MODE ?? "local";

if (
  executionMode !== "local" &&
  executionMode !== "codex-cloud" &&
  executionMode !== "codex-cloud-ec2"
) {
  throw new Error("FACTORY_EXECUTION_MODE must be local, codex-cloud or codex-cloud-ec2");
}

function requiredRemoteSetting(name: string): string {
  const value = process.env[name]?.trim();

  if (!value) {
    throw new Error(`Codex Cloud / EC2 mode requires ${name}`);
  }

  return value;
}

const cloudBackend = process.env.FACTORY_CODEX_CLOUD_BACKEND ?? "legacy";

const qaWorkerConfig = createQaWorkerConfig();

if (executionMode !== "local" && cloudBackend !== "legacy" && cloudBackend !== "codex-new-cloud") {
  throw new Error("FACTORY_CODEX_CLOUD_BACKEND must be legacy or codex-new-cloud");
}

const cloudConfig =
  executionMode !== "local"
    ? {
        backend:
          cloudBackend === "codex-new-cloud" ? ("codex-new-cloud" as const) : ("legacy" as const),
        environmentId: requiredRemoteSetting("FACTORY_CODEX_CLOUD_ENVIRONMENT_ID"),
        baseBranch: requiredRemoteSetting("FACTORY_CODEX_CLOUD_BASE_BRANCH"),
      }
    : undefined;

const remoteConfig =
  executionMode === "codex-cloud-ec2"
    ? {
        workerId: requiredRemoteSetting("FACTORY_QA_WORKER_ID"),
        instanceId: requiredRemoteSetting("FACTORY_QA_INSTANCE_ID"),
        region: requiredRemoteSetting("FACTORY_QA_WORKER_REGION"),
        keyArn: requiredRemoteSetting("FACTORY_QA_BOOTSTRAP_KMS_KEY_ARN"),
      }
    : undefined;

if (remoteConfig) {
  requireReusableWorkerId(remoteConfig.workerId);

  if (
    !/^i-[a-f0-9]{8}(?:[a-f0-9]{9})?$/u.test(remoteConfig.instanceId) ||
    !/^arn:aws(?:-us-gov|-cn)?:kms:[a-z0-9-]+:[0-9]{12}:key\/[a-zA-Z0-9-]+$/u.test(
      remoteConfig.keyArn,
    )
  ) {
    throw new Error("Codex Cloud / EC2 mode requires a pinned EC2 instance and KMS key ARN");
  }
}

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

const startDrained = process.env.FACTORY_START_DRAINED ?? "0";

if (startDrained !== "0" && startDrained !== "1") {
  throw new Error("FACTORY_START_DRAINED must be 0 or 1");
}

if (startDrained === "1" && deploymentPort === undefined) {
  throw new Error("FACTORY_START_DRAINED requires FACTORY_DEPLOY_PORT");
}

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

const qaEvidenceMode = process.env.FACTORY_QA_EVIDENCE_MODE ?? "local";

if (qaEvidenceMode !== "local" && qaEvidenceMode !== "s3") {
  throw new Error("FACTORY_QA_EVIDENCE_MODE must be local or s3");
}

const qaEvidenceBucket = process.env.FACTORY_QA_EVIDENCE_BUCKET;

const qaEvidenceRegion = process.env.FACTORY_QA_EVIDENCE_REGION;

// Evidence links open control-panel pages, which read verified S3 evidence via the control plane.
if (
  process.env.FACTORY_QA_EVIDENCE_PAGE_ORIGIN &&
  (qaEvidenceMode !== "s3" || !qaEvidenceBucket || !process.env.FACTORY_CONTROL_PLANE_TOKEN)
) {
  throw new Error("QA evidence pages require S3 evidence and the control plane");
}

const qaEvidencePages = createQaEvidencePageConfig();

if (
  qaEvidenceMode === "s3" &&
  (!qaEvidenceBucket || !qaEvidenceRegion || workerHttpsPort === undefined)
) {
  throw new Error("Remote QA evidence requires a bucket, region and worker HTTPS listener");
}

if (remoteConfig && (workerTransport !== "work-order" || qaEvidenceMode !== "s3")) {
  throw new Error("Codex Cloud / EC2 mode requires work-order HTTPS transport and S3 QA evidence");
}

const qaEvidenceClient =
  qaEvidenceMode === "s3" && qaEvidenceRegion
    ? new S3Client({ region: qaEvidenceRegion, forcePathStyle: true, maxAttempts: 1 })
    : undefined;

const qaEvidenceVerifier =
  qaEvidenceClient && qaEvidenceBucket
    ? new S3QaEvidenceVerifier(qaEvidenceBucket, qaEvidenceClient)
    : undefined;

const database = openFactoryDatabase(databasePath);

const store = new TaskStore(database);

let agentTurns: AgentTurnRunner | undefined;

let slackRouter: SlackThreadRouter | undefined;

let slackSocket: SlackSocketMode | undefined;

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

const qaEvidenceDelivery =
  qaEvidencePages && notion
    ? new NotionQaEvidenceDelivery(store, notion, qaEvidencePages, console.error)
    : undefined;

const softwareLauncher =
  !cloudConfig && (softwareWorkspaceRoot || softwareAgentExecutable)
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

          agentTurns?.notifyProgress();
        },
        process.env.FACTORY_SOFTWARE_LOG_ROOT ??
          process.env.FACTORY_QA_ARTIFACT_ROOT ??
          "artifacts",
        workOrderUrl,
      )
    : new UnsupportedWorkerLauncher("software");

const qaLauncher =
  !remoteConfig && (qaWorkspaceRoot || qaAgentExecutable)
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

          agentTurns?.notifyProgress();
        },
        workOrderUrl,
      )
    : new UnsupportedWorkerLauncher("QA");

const localDispatcher =
  !remoteConfig &&
  ((!cloudConfig && (softwareWorkspaceRoot || softwareAgentExecutable)) ||
    qaWorkspaceRoot ||
    qaAgentExecutable)
    ? workOrderUrl
      ? new WorkOrderDispatcher(store, softwareLauncher, qaLauncher, cloudConfig ? "qa" : undefined)
      : new LocalDispatcher(
          store,
          softwareLauncher,
          qaLauncher,
          undefined,
          undefined,
          cloudConfig ? "qa" : undefined,
        )
    : undefined;

const controlPlane = remoteConfig
  ? new Ec2WorkerControlPlane(remoteConfig.instanceId, { region: remoteConfig.region })
  : undefined;

const bootstrapMailbox = remoteConfig
  ? new WorkerBootstrapMailbox({ region: remoteConfig.region })
  : undefined;

const bucket = process.env.FACTORY_AGENT_SESSION_BUCKET;

const region = process.env.FACTORY_AGENT_SESSION_REGION;

if (slackConfig && (!bucket || !region)) {
  throw new Error("Slack requires FACTORY_AGENT_SESSION_BUCKET and FACTORY_AGENT_SESSION_REGION");
}

const sessionClient = bucket && region ? new S3Client({ region }) : undefined;

const conversationStore = new ConversationStore(database);

const sessionObjects =
  bucket && region && sessionClient ? new S3SessionStore(bucket, region, sessionClient) : undefined;

if (remoteConfig && (!controlPlane || !bootstrapMailbox || !sessionObjects || !workOrderUrl)) {
  throw new Error("Remote QA requires the pinned EC2 worker, HTTPS origin and session bucket");
}

const remoteQa =
  remoteConfig &&
  controlPlane &&
  bootstrapMailbox &&
  sessionObjects &&
  bucket &&
  region &&
  workOrderUrl
    ? new WarmQaCoordinator({
        database,
        store,
        objects: sessionObjects,
        bucket,
        region,
        workerId: remoteConfig.workerId,
        instanceId: remoteConfig.instanceId,
        keyArn: remoteConfig.keyArn,
        origin: workOrderUrl,
        control: controlPlane,
        mailbox: bootstrapMailbox,
        agentConfigRoot: process.env.FACTORY_AGENT_CONFIG_ROOT,
        idleTimeoutMs: qaWorkerConfig.idleTimeoutMs,
        // Slack QA turns wait in one first-come line with queued QA work.
        turns: {
          line: () => slackRouter?.qaLine() ?? [],
          ready: () => slackRouter?.wake(),
        },
        stateChanged: () => {
          agentTurns?.notifyProgress();
          runner?.wake();
          slackRouter?.wake();
        },
      })
    : undefined;

const cloudDispatcher = cloudConfig
  ? new CodexCloudDispatcher(store, {
      ...cloudConfig,
      // Without local QA configuration, leave QA queued rather than starting
      // a software fallback or silently treating it as completed.
      qaDispatcher: remoteQa ??
        localDispatcher ?? { dispatchNext: async () => ({ type: "paused" as const }) },
      codexExecutable: process.env.FACTORY_CODEX_EXECUTABLE,
      newCloudExecutable: process.env.FACTORY_CODEX_NEW_CLOUD_EXECUTABLE,
      githubExecutable: process.env.FACTORY_GITHUB_EXECUTABLE,
    })
  : undefined;

const dispatcher = cloudDispatcher ?? localDispatcher;

const turns = sessionObjects
  ? new ConversationTurnCoordinator(conversationStore, sessionObjects)
  : undefined;

const slackThreads = slackConfig ? new SlackThreadStore(database) : undefined;

const drain = new DeploymentDrain(database, dispatcher, () => {
  const workers = remoteQa
    ? remoteQa.activeWorkerCount()
    : softwareLauncher.activeWorkerCount() + qaLauncher.activeWorkerCount();

  // A Slack turn waiting for the QA slot runs nothing and does not hold a deploy.
  return workers + (slackThreads?.activeTurns() ?? 0);
});

// Apply before constructing admission routes or starting the automatic runner.
if (startDrained === "1") {
  drain.begin();
}

const runner =
  dispatcher || qaEvidenceDelivery
    ? new CoordinatorRunner(
        store,
        {
          reconcile: async () => {
            await drain.reconcile();
            agentTurns?.notifyProgress();
          },
          dispatchNext: async () => {
            try {
              return await drain.dispatchNext();
            } finally {
              agentTurns?.notifyProgress();
            }
          },
        },
        notion,
        console.error,
        1_000,
        notion,
        notionConfig.intervalMs,
        undefined,
        qaEvidenceDelivery,
      )
    : undefined;

const stateChanged = () => {
  agentTurns?.notifyProgress();
  runner?.wake();
  slackRouter?.wake();
};

if (slackConfig && slackThreads && sessionObjects) {
  if (cloudConfig && cloudConfig.backend !== "codex-new-cloud") {
    throw new Error("Remote Slack software conversations require the codex-new-cloud backend");
  }

  if (cloudConfig && !remoteQa) {
    throw new Error("Remote Slack QA conversations require the EC2 QA session worker");
  }

  const slack = new SlackClient({ botToken: slackConfig.botToken });
  const identity = await slack.getIdentity();
  const qaAvailable = Boolean(remoteQa || qaWorkspaceRoot || qaAgentExecutable);

  if (!slackConfig.workspaceIds.includes(identity.workspaceId)) {
    throw new Error("Slack bot workspace is not in FACTORY_SLACK_WORKSPACE_IDS");
  }

  const membership = new SlackMembership({ slack, workspaceIds: slackConfig.workspaceIds });
  await membership.verify(identity.botUserId);

  const jev = new JevSelector({
    codex: {
      executable: process.env.FACTORY_CODEX_EXECUTABLE ?? "codex",
      model: process.env.FACTORY_CODEX_MODEL,
      mcps: { enabled: [], disabled: [] },
    },
  });

  const agents = new AgentTurnRunner({
    conversations: new LocalConversationRunner(conversationStore, sessionObjects),
    softwareConversations: cloudConfig
      ? new CloudConversationRunner(new CloudConversationStore(database), {
          environmentId: cloudConfig.environmentId,
          baseBranch: cloudConfig.baseBranch,
          executable: process.env.FACTORY_CODEX_NEW_CLOUD_EXECUTABLE,
          agentConfigRoot: process.env.FACTORY_AGENT_CONFIG_ROOT,
        })
      : undefined,
    qaConversations: remoteQa,
    qa: qaAvailable ? new QaTurnWorkflow(store, qaEvidencePages) : undefined,
    wake: () => runner?.wake(),
  });

  agentTurns = agents;

  const executor = new SlackTurnExecutor({
    agents,
    slack,
    // Thread context follows the same rule as driving Factory: full members only.
    admits: (userId) => membership.admits(userId),
    onError: (error) => console.error(error.message),
  });

  const status = new SlackTurnStatus({
    client: slack,
    onError: (error) => console.error(error.message),
  });

  const router = new SlackThreadRouter({
    store: slackThreads,
    selectAgent: async (turn) => jev.select(await executor.transcript(turn)),
    executeTurn: (turn) => executor.executeTurn(turn),
    showProgress: (progress) => status.showProgress(progress),
    postReply: (reply) => status.postReply(reply),
    resumable: remoteQa ? (binding) => remoteQa.admitsWaitingTurn(binding.id) : undefined,
    onIssue: (issue) => {
      console.error(issue.message);
    },
    onBlocked: (issue) => {
      void status
        .postReply({
          channelId: issue.binding.channelId,
          threadTs: issue.binding.threadTs,
          text: `${issue.message}\nFactory will not automatically replay this turn. An operator must inspect and reconcile it.`,
        })
        .catch((error: Error) => {
          console.error(error.message);
        });
    },
  });

  slackRouter = router;

  slackSocket = new SlackSocketMode({
    appToken: slackConfig.appToken,
    botUserId: identity.botUserId,
    workspaceIds: slackConfig.workspaceIds,
    admits: async (userId) => {
      const admitted = await membership.admits(userId);

      if (!admitted) {
        console.error(`Ignored Slack message from ${userId}: not a full member of the workspace`);
      }

      return admitted;
    },
    onMessage: async (message) => {
      router.accept(message);
    },
    onError: (error) => console.error(error.message),
  });
}

const server = turns
  ? createConversationCoordinatorServer(
      store,
      turns,
      undefined,
      dispatcher ? drain : undefined,
      notion,
      stateChanged,
      qaEvidenceVerifier,
    )
  : createCoordinatorServer(
      store,
      undefined,
      dispatcher ? drain : undefined,
      notion,
      stateChanged,
      qaEvidenceVerifier,
    );

const deploymentServer =
  deploymentPort === undefined
    ? undefined
    : createDeploymentControlServer(
        drain,
        () => {
          slackRouter?.start();
          stateChanged();
        },
        () => slackRouter?.stop(),
      );

const controlPlaneToken = process.env.FACTORY_CONTROL_PLANE_TOKEN;

const controlHandler = controlPlaneToken
  ? createControlPlaneHandler({
      database,
      store,
      drain,
      token: controlPlaneToken,
      agents: controlAgents,
      connections: () => ({
        slack: Boolean(slackConfig),
        notion: Boolean(notion),
        github: "Runtime credentials",
        evidence: Boolean(qaEvidencePages),
      }),
      changed: stateChanged,
      pause: () => slackRouter?.stop(),
      resume: () => slackRouter?.start(),
      notion,
      syncEvidence: qaEvidenceDelivery ? () => qaEvidenceDelivery.sync() : undefined,
      evidenceFiles:
        qaEvidenceClient && qaEvidenceBucket
          ? new QaEvidenceFiles(qaEvidenceBucket, qaEvidenceClient)
          : undefined,
    })
  : undefined;

// The operator API listens on loopback only. The control panel runs on the same host
// and reaches it over loopback; workers and the worker HTTPS listener never route it.
const controlServer = controlHandler
  ? createServer((request, response) => {
      void controlHandler(
        request,
        response,
        new URL(request.url ?? "/", "http://control.local").pathname,
      ).then((handled) => {
        if (!handled) {
          response.writeHead(404).end();
        }

        return null;
      });
    })
  : undefined;

const controlPort = Number(process.env.FACTORY_CONTROL_PLANE_PORT ?? 3213);

if (controlServer && (!Number.isInteger(controlPort) || controlPort < 1 || controlPort > 65535)) {
  throw new Error("Invalid control-plane port");
}

// Inside the deployed container this is 0.0.0.0, published only to host loopback.
const controlHost = process.env.FACTORY_CONTROL_PLANE_HOST ?? "127.0.0.1";

if (controlServer && controlHost !== "127.0.0.1" && controlHost !== "0.0.0.0") {
  throw new Error("Control-plane host must be 127.0.0.1 or 0.0.0.0");
}

if (
  controlServer &&
  (controlPort === port || controlPort === deploymentPort || controlPort === workerHttpsPort)
) {
  throw new Error("Control-plane port must differ from the other Factory listeners");
}

controlServer?.listen(controlPort, controlHost);

const workerHttpsServer =
  workerHttpsPort !== undefined && workerTlsCertPath && workerTlsKeyPath
    ? createWorkerHttpsServer(
        store,
        {
          cert: readFileSync(workerTlsCertPath),
          key: readFileSync(workerTlsKeyPath),
        },
        stateChanged,
        undefined,
        qaEvidenceVerifier,
        remoteQa
          ? (request, response, pathname) => remoteQa.handle(request, response, pathname)
          : undefined,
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

  if (!drain.status().draining) {
    slackRouter?.start();
  }

  void slackSocket?.start().catch((error: Error) => {
    slackRouter?.stop();
    console.error(error.message);
    server.close();
  });
});

server.once("close", () => {
  slackRouter?.stop();
  agentTurns?.stop();
  void slackSocket?.stop().catch((error: Error) => {
    console.error(error.message);
  });
  runner?.stop();
  deploymentServer?.close();
  controlServer?.close();
  workerHttpsServer?.close();
  sessionClient?.destroy();
  qaEvidenceClient?.destroy();
  controlPlane?.destroy();
  bootstrapMailbox?.destroy();
});
