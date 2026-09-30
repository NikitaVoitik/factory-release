import {
  DescribeInstancesCommand,
  EC2Client,
  StartInstancesCommand,
  StopInstancesCommand,
  type EC2ClientConfig,
} from "@aws-sdk/client-ec2";
import type { StartInstanceControlPlane } from "./reusable-worker-start-coordinator.ts";
import type {
  InstanceControlPlane,
  InstanceObservation,
} from "./reusable-worker-stop-coordinator.ts";

interface PinnedEc2Configuration {
  readonly region: string;
  readonly endpoint?: string;
  readonly credentials?: EC2ClientConfig["credentials"];
}

const CALL_DEADLINE_MS = 10_000;

/** One pinned QA instance. Unknown EC2 outcomes belong to the durable lease, not a retry loop. */
export class Ec2WorkerControlPlane implements StartInstanceControlPlane, InstanceControlPlane {
  private readonly client: EC2Client;
  private readonly instanceId: string;

  constructor(instanceId: string, config: PinnedEc2Configuration) {
    if (!/^i-[a-f0-9]{8}(?:[a-f0-9]{9})?$/u.test(instanceId) || !config.region.trim()) {
      throw new Error("A pinned EC2 instance and region are required");
    }

    if (config.endpoint) {
      const endpoint = new URL(config.endpoint);

      if (
        (endpoint.protocol !== "https:" &&
          !(endpoint.protocol === "http:" && endpoint.hostname === "127.0.0.1")) ||
        endpoint.username ||
        endpoint.password ||
        endpoint.pathname !== "/" ||
        endpoint.search ||
        endpoint.hash
      ) {
        throw new Error("EC2 endpoint must be an HTTPS origin or a loopback test endpoint");
      }
    }

    this.instanceId = instanceId;
    // Do not permit a supplied retry strategy: after a lost Start/Stop reply,
    // another SDK attempt could issue the same operation with unknown effects.
    this.client = new EC2Client({
      region: config.region,
      endpoint: config.endpoint,
      credentials: config.credentials,
      maxAttempts: 1,
    });
  }

  async startInstance(instanceId: string): Promise<{ readonly instanceId: string }> {
    this.requirePinned(instanceId);

    try {
      const result = await this.client.send(
        new StartInstancesCommand({ InstanceIds: [instanceId] }),
        { abortSignal: AbortSignal.timeout(CALL_DEADLINE_MS) },
      );

      const change = result.StartingInstances;

      if (change?.length !== 1 || change[0]?.InstanceId !== instanceId) {
        throw new Error("Unverified EC2 start identity");
      }

      return { instanceId: change[0].InstanceId };
    } catch {
      // Provider exceptions may contain private metadata. The caller fences
      // the lease and reconciles an uncertain start instead of retrying.
      throw new Error("EC2 start outcome is unknown");
    }
  }

  async stopInstance(instanceId: string): Promise<InstanceObservation | null> {
    this.requirePinned(instanceId);

    try {
      const result = await this.client.send(
        new StopInstancesCommand({ InstanceIds: [instanceId] }),
        { abortSignal: AbortSignal.timeout(CALL_DEADLINE_MS) },
      );

      const change = result.StoppingInstances;

      if (change?.length !== 1 || change[0]?.InstanceId !== instanceId) {
        throw new Error("Unverified EC2 stop identity");
      }

      const state = change[0].CurrentState?.Name;

      if (state !== "stopping" && state !== "stopped") {
        throw new Error("Unexpected EC2 stop state");
      }

      return { instanceId: change[0].InstanceId, state };
    } catch {
      throw new Error("EC2 stop outcome is unknown");
    }
  }

  async describeInstance(instanceId: string): Promise<InstanceObservation | null> {
    this.requirePinned(instanceId);

    try {
      const result = await this.client.send(
        new DescribeInstancesCommand({ InstanceIds: [instanceId] }),
        { abortSignal: AbortSignal.timeout(CALL_DEADLINE_MS) },
      );

      const instances =
        result.Reservations?.flatMap((reservation) => reservation.Instances ?? []) ?? [];

      if (instances.length === 0) {
        return null;
      }

      const instance = instances[0];

      if (instances.length !== 1 || instance?.InstanceId !== instanceId || !instance.State?.Name) {
        throw new Error("Unverified EC2 observation");
      }

      return { instanceId: instance.InstanceId, state: instance.State.Name };
    } catch {
      // No observation is not evidence that a host is stopped.
      throw new Error("EC2 instance observation failed");
    }
  }

  destroy(): void {
    this.client.destroy();
  }

  private requirePinned(instanceId: string): void {
    if (instanceId !== this.instanceId) {
      throw new Error("EC2 operation does not match pinned worker");
    }
  }
}
