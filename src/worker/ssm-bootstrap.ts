import {
  GetParameterCommand,
  PutParameterCommand,
  SSMClient,
  type SSMClientConfig,
} from "@aws-sdk/client-ssm";
import * as v from "valibot";
import { requireReusableWorkerId } from "../reusable-worker-id.ts";

const KMS_KEY_ARN = /^arn:aws(?:-us-gov|-cn)?:kms:[a-z0-9-]+:[0-9]{12}:key\/[a-zA-Z0-9-]+$/u;

const ACTIVE_BOOTSTRAP = v.strictObject({
  attemptId: v.pipe(v.string(), v.regex(/^[a-zA-Z0-9-]{1,128}$/u)),
  bearerToken: v.pipe(v.string(), v.regex(/^[a-zA-Z0-9_-]{1,256}$/u)),
});

const WARM_BOOTSTRAP = v.strictObject({
  kind: v.literal("qa-session"),
  leaseId: v.pipe(
    v.string(),
    v.regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu),
  ),
  bearerToken: v.pipe(v.string(), v.regex(/^[a-zA-Z0-9_-]{1,256}$/u)),
});

export type WarmBootstrapObservation =
  | { readonly leaseId: string; readonly bearerToken: string; readonly version: number }
  | { readonly inactive: true; readonly version: number };

function requireVersion(version: number | undefined, operation: string): number {
  if (!Number.isSafeInteger(version) || version === undefined || version <= 0) {
    throw new Error(`Worker bootstrap ${operation} returned no usable parameter version`);
  }

  return version;
}

export function workerBootstrapParameterName(workerId: string): string {
  requireReusableWorkerId(workerId);

  return `/product/factory/workers/${workerId}/bootstrap`;
}

function requireKmsKeyArn(keyArn: string): void {
  if (!KMS_KEY_ARN.test(keyArn)) {
    throw new Error("Worker bootstrap requires a KMS key ARN");
  }
}

async function putBootstrap(
  client: SSMClient,
  workerId: string,
  keyArn: string,
  value: string,
): Promise<number> {
  const name = workerBootstrapParameterName(workerId);

  requireKmsKeyArn(keyArn);

  try {
    const output = await client.send(
      new PutParameterCommand({
        Name: name,
        Value: value,
        Type: "SecureString",
        KeyId: keyArn,
        Overwrite: true,
      }),
    );

    return requireVersion(output.Version, "write");
  } catch {
    // SDK/service errors may contain the request payload. Never surface a
    // failed write's token through logs, status endpoints, or a receipt.
    throw new Error("Worker bootstrap write failed; lease ownership is uncertain");
  }
}

async function getBootstrap(
  client: SSMClient,
  workerId: string,
): Promise<{ readonly attemptId: string; readonly bearerToken: string; readonly version: number }> {
  const name = workerBootstrapParameterName(workerId);

  try {
    const output = await client.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
    const parameter = output.Parameter;
    const version = requireVersion(parameter?.Version, "read");

    if (parameter?.Name !== name || parameter.Type !== "SecureString" || !parameter.Value) {
      throw new Error("No active bootstrap");
    }

    const payload = v.parse(ACTIVE_BOOTSTRAP, JSON.parse(parameter.Value));

    return { ...payload, version };
  } catch {
    // Malformed, stale, missing or inactive mailboxes must never start work.
    throw new Error("Worker bootstrap is not active");
  }
}

// PutParameter(Overwrite) is non-idempotent: a retry after a lost response
// creates a second version. Own the client so callers cannot accidentally use
// the SDK's default retry policy for bootstrap writes or inactive markers.
export class WorkerBootstrapMailbox {
  readonly #client: SSMClient;

  constructor(config: SSMClientConfig) {
    // A caller-provided retryStrategy takes precedence over maxAttempts in
    // Smithy. Do not let one override the single-attempt write contract.
    this.#client = new SSMClient({ ...config, retryStrategy: undefined, maxAttempts: 1 });
  }

  async publish(
    workerId: string,
    keyArn: string,
    attemptId: string,
    bearerToken: string,
  ): Promise<number> {
    const payload = v.safeParse(ACTIVE_BOOTSTRAP, { attemptId, bearerToken });

    if (!payload.success) {
      throw new Error("Invalid worker bootstrap identifiers");
    }

    return putBootstrap(this.#client, workerId, keyArn, JSON.stringify(payload.output));
  }

  clear(workerId: string, keyArn: string): Promise<number> {
    // Keep the fixed name while replacing the current value with an inactive
    // marker. Old SSM versions are not erased; IAM must deny GetParameterHistory.
    return putBootstrap(this.#client, workerId, keyArn, '{"inactive":true}');
  }

  async publishWarm(
    workerId: string,
    invocation: { readonly leaseId: string; readonly bearerToken: string },
    keyArn: string,
  ): Promise<number> {
    const payload = v.safeParse(WARM_BOOTSTRAP, { ...invocation, kind: "qa-session" });

    if (!payload.success) {
      throw new Error("Invalid warm worker bootstrap identifiers");
    }

    return putBootstrap(this.#client, workerId, keyArn, JSON.stringify(payload.output));
  }

  async observeWarm(workerId: string): Promise<WarmBootstrapObservation> {
    const name = workerBootstrapParameterName(workerId);

    try {
      const output = await this.#client.send(
        new GetParameterCommand({ Name: name, WithDecryption: true }),
        { abortSignal: AbortSignal.timeout(30_000) },
      );

      const parameter = output.Parameter;
      const version = requireVersion(parameter?.Version, "read");

      if (parameter?.Name !== name || parameter.Type !== "SecureString" || !parameter.Value) {
        throw new Error("Invalid warm bootstrap");
      }

      // Only the exact marker produced by clear() denotes an idle mailbox.
      if (parameter.Value === '{"inactive":true}') {
        return { inactive: true, version };
      }

      const { leaseId, bearerToken } = v.parse(WARM_BOOTSTRAP, JSON.parse(parameter.Value));

      return { leaseId, bearerToken, version };
    } catch {
      throw new Error("Warm worker bootstrap observation failed");
    }
  }

  read(workerId: string): Promise<{
    readonly attemptId: string;
    readonly bearerToken: string;
    readonly version: number;
  }> {
    return getBootstrap(this.#client, workerId);
  }

  destroy(): void {
    this.#client.destroy();
  }
}
