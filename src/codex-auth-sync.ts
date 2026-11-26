import {
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from "@aws-sdk/client-s3";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import * as v from "valibot";

// S3 holds the freshest ChatGPT file-cache login. The Mac bootstraps it with
// factory_credentials.py publish; consumers write back what Codex CLI renewed,
// only when it outlives the stored copy and only if that copy is unchanged since
// it was read (If-Match). Renewal itself is always the official Codex CLI; this
// module never implements OAuth refresh and never logs, returns or rethrows
// token material, CLI output or provider/S3 error text.
const KEY = "codex/auth.json";

// Same bound and download validity margin as tools/factory_credentials.py.
const LIMIT = 128 * 1024;

const VALIDITY_MARGIN_SECONDS = 60;

const TIMEOUT_MS = 15_000;

// Leaves S3 reads/writes room inside the native bridge's 120-second command bound.
const RENEWAL_TIMEOUT_MS = 45_000;

const STRING = v.pipe(v.string(), v.nonEmpty());

const AUTH = v.object({
  auth_mode: v.literal("chatgpt"),
  OPENAI_API_KEY: v.optional(v.nullable(v.literal(""))),
  tokens: v.object({
    access_token: STRING,
    account_id: STRING,
    refresh_token: v.optional(STRING),
    id_token: v.optional(STRING),
  }),
});

const CLAIMS = v.object({
  exp: v.pipe(v.number(), v.finite()),
  "https://api.openai.com/auth": v.object({
    chatgpt_account_id: STRING,
    user_id: v.optional(STRING),
    chatgpt_user_id: v.optional(STRING),
  }),
});

export interface CodexLogin {
  readonly expiresAt: number;
  readonly accountId: string;
}

interface CredentialObject {
  readonly bucket: string;
  readonly accountId: string;
  readonly client: S3Client;
}

/** Structure and identity only; callers decide which expiry is acceptable. */
export function parseCodexLogin(bytes: Buffer): CodexLogin | undefined {
  try {
    const auth = v.parse(AUTH, JSON.parse(bytes.toString("utf8")));
    const parts = auth.tokens.access_token.split(".");

    if (parts.length !== 3) {
      return undefined;
    }

    const claims = v.parse(
      CLAIMS,
      JSON.parse(Buffer.from(parts[1] ?? "", "base64url").toString("utf8")),
    );

    const identity = claims["https://api.openai.com/auth"];

    if (
      identity.chatgpt_account_id !== auth.tokens.account_id ||
      !(identity.user_id ?? identity.chatgpt_user_id)
    ) {
      return undefined;
    }

    return { expiresAt: claims.exp, accountId: auth.tokens.account_id };
  } catch {
    return undefined;
  }
}

function usable(login: CodexLogin | undefined): login is CodexLogin {
  return login !== undefined && login.expiresAt > Date.now() / 1000 + VALIDITY_MARGIN_SECONDS;
}

/** Pinned like factory_credentials.py: factory-credentials-ACCOUNT-REGION, owner ACCOUNT. */
function credentialObject(
  environment: NodeJS.ProcessEnv,
  client: S3Client | undefined,
): CredentialObject | undefined {
  const accountId = environment.FACTORY_CREDENTIALS_ACCOUNT_ID ?? "";
  const region = environment.AWS_REGION ?? "";

  if (!/^\d{12}$/u.test(accountId) || !/^[a-z]{2}(?:-[a-z]+)+-[1-9]\d*$/u.test(region)) {
    return undefined;
  }

  return {
    bucket: `factory-credentials-${accountId}-${region}`,
    accountId,
    client: client ?? new S3Client({ region, maxAttempts: 1 }),
  };
}

async function readRemote(target: CredentialObject) {
  const response = await target.client.send(
    new GetObjectCommand({
      Bucket: target.bucket,
      Key: KEY,
      ExpectedBucketOwner: target.accountId,
      Range: `bytes=0-${LIMIT}`,
    }),
    { abortSignal: AbortSignal.timeout(TIMEOUT_MS) },
  );

  const bytes = Buffer.from((await response.Body?.transformToByteArray()) ?? []);

  if (!response.ETag || bytes.length === 0 || bytes.length > LIMIT) {
    throw new Error("Credential object is unavailable or oversized");
  }

  return { bytes, etag: response.ETag, login: parseCodexLogin(bytes) };
}

/** A bounded, nonsymlink regular file owned by this process's user. */
async function readOwned(path: string): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);

  try {
    const info = await file.stat();

    if (!info.isFile() || info.uid !== process.getuid?.() || info.size < 1 || info.size > LIMIT) {
      throw new Error("Codex login cache is not a bounded owned file");
    }

    return await file.readFile();
  } finally {
    await file.close();
  }
}

export type CodexAuthWriteBackOutcome =
  | "disabled"
  | "unchanged"
  | "local-invalid"
  | "account-changed"
  | "not-newer"
  | "uploaded"
  | "conflict"
  | "failed";

/** Replace the stored login only if `local` outlives it and it is unchanged since read. */
async function publishNewer(
  target: CredentialObject,
  local: Buffer,
  login: CodexLogin,
): Promise<CodexAuthWriteBackOutcome> {
  const remote = await readRemote(target);

  // An unrecognized or different-account object is an operator publication;
  // the Mac bootstrap wins over a consumer's renewal of an older login.
  if (!remote.login || remote.login.accountId !== login.accountId) {
    return "account-changed";
  }

  if (login.expiresAt <= remote.login.expiresAt) {
    return "not-newer";
  }

  try {
    await target.client.send(
      new PutObjectCommand({
        Bucket: target.bucket,
        Key: KEY,
        Body: local,
        ContentType: "application/json",
        IfMatch: remote.etag,
        ServerSideEncryption: "AES256",
        ExpectedBucketOwner: target.accountId,
      }),
      { abortSignal: AbortSignal.timeout(TIMEOUT_MS) },
    );
  } catch (error) {
    // Another writer replaced the object after our read; its token stays.
    if (
      error instanceof S3ServiceException &&
      (error.$metadata.httpStatusCode === 412 || error.$metadata.httpStatusCode === 409)
    ) {
      return "conflict";
    }

    throw error;
  }

  return "uploaded";
}

/**
 * Worker side. Codex CLI renews through the per-session auth.json symlink, i.e.
 * in place in the managed CODEX_HOME file; this compares that file with the login
 * installed at boot. Every outcome is advisory and must not affect the QA result.
 */
export class CodexAuthWriteBack {
  private readonly path: string | undefined;
  private readonly target: CredentialObject | undefined;
  private baseline: Buffer | undefined;

  private constructor(
    path: string | undefined,
    target: CredentialObject | undefined,
    baseline: Buffer | undefined,
  ) {
    this.path = path;
    this.target = target;
    this.baseline = baseline;
  }

  static async start(
    environment: NodeJS.ProcessEnv = process.env,
    client?: S3Client,
  ): Promise<CodexAuthWriteBack> {
    const home =
      environment.CODEX_HOME ?? (environment.HOME ? join(environment.HOME, ".codex") : undefined);

    const path = home ? join(home, "auth.json") : undefined;
    const baseline = path ? await readOwned(path).catch(() => undefined) : undefined;

    return new CodexAuthWriteBack(path, credentialObject(environment, client), baseline);
  }

  async sync(): Promise<CodexAuthWriteBackOutcome> {
    const outcome = await this.attempt().catch(() => "failed" as const);
    // Fixed vocabulary only: journal-visible, never a token, path or S3 message.
    console.error(`Codex auth write-back: ${outcome}`);

    return outcome;
  }

  private async attempt(): Promise<CodexAuthWriteBackOutcome> {
    if (!this.path || !this.target) {
      return "disabled";
    }

    const local = await readOwned(this.path);

    if (this.baseline?.equals(local)) {
      return "unchanged";
    }

    const login = parseCodexLogin(local);

    // The boot login may be expired (Codex renews it on first use); only a
    // currently usable renewal is ever published.
    if (!usable(login)) {
      return "local-invalid";
    }

    const outcome = await publishNewer(this.target, local, login);

    if (outcome === "uploaded") {
      this.baseline = local;
    }

    return outcome;
  }
}

/** Atomic 0600 replacement by this user, refusing to replace a newer login. */
async function installLogin(codexHome: string, bytes: Buffer, login: CodexLogin) {
  const path = join(codexHome, "auth.json");
  const info = await lstat(path);

  if (!info.isFile() || info.uid !== process.getuid?.()) {
    return false;
  }

  const temporary = join(codexHome, `.auth-${randomUUID()}.tmp`);

  const file = await open(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );

  try {
    try {
      await file.writeFile(bytes);
      await file.chmod(0o600);
      await file.sync();
    } finally {
      await file.close();
    }

    // A local Codex CLI may have renewed meanwhile; never replace a newer file.
    const latest = parseCodexLogin(await readOwned(path));

    if (latest && latest.expiresAt >= login.expiresAt) {
      return false;
    }

    await rename(temporary, path);

    return true;
  } finally {
    await rm(temporary, { force: true });
  }
}

/**
 * One renewal per CODEX_HOME at a time: concurrent refreshes from the same
 * rotating refresh token can invalidate it. A waiter never renews; it rereads.
 */
async function renewOnce(codexHome: string, environment: NodeJS.ProcessEnv): Promise<void> {
  const lock = join(codexHome, ".factory-renewal.lock");
  const stale = RENEWAL_TIMEOUT_MS + 15_000;
  const deadline = Date.now() + stale;

  /* eslint-disable no-await-in-loop -- the lock holder's progress is observed sequentially */
  for (;;) {
    try {
      await (
        await open(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
      ).close();

      break;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
        throw error;
      }

      const held = await lstat(lock).catch(() => undefined);

      if (held && Date.now() - held.mtimeMs > stale) {
        // Only a crashed holder outlives the bounded renewal.
        await rm(lock, { force: true });
      } else if (!held) {
        continue;
      } else if (Date.now() > deadline) {
        return;
      } else {
        await wait(250);

        if (!(await lstat(lock).catch(() => undefined))) {
          return;
        }
      }
    }
  }
  /* eslint-enable no-await-in-loop */

  try {
    // The installed official CLI owns OAuth renewal; any Codex backend call
    // renews an expired token first. Its output is never read or logged.
    await new Promise<void>((resolve) => {
      const child = spawn("codex", ["cloud", "list", "--limit", "1"], {
        cwd: codexHome,
        env: { ...environment, CODEX_HOME: codexHome },
        stdio: "ignore",
        timeout: RENEWAL_TIMEOUT_MS,
        killSignal: "SIGKILL",
      });

      child.once("error", () => resolve());
      child.once("close", () => resolve());
    });
  } finally {
    await rm(lock, { force: true });
  }
}

type CodexAuthAdoption = "adopted" | "current" | "local-invalid" | "account-changed" | "failed";

/** Install the stored login if it is a same-account login newer than the local one. */
async function adoptNewer(target: CredentialObject, codexHome: string): Promise<CodexAuthAdoption> {
  const current = parseCodexLogin(await readOwned(join(codexHome, "auth.json")));

  if (!current) {
    return "local-invalid";
  }

  const remote = await readRemote(target);

  // An unrecognized or different-account object is an operator publication;
  // replacing the local login with it is the operator's decision.
  if (!remote.login || remote.login.accountId !== current.accountId) {
    return "account-changed";
  }

  if (remote.login.expiresAt <= current.expiresAt) {
    return "current";
  }

  return (await installLogin(codexHome, remote.bytes, remote.login)) ? "adopted" : "current";
}

/**
 * Coordinator side, around a Codex CLI run that uses the installed login in
 * place. Other consumers renew the shared login and rotate its refresh token, so
 * the local copy can be superseded before it expires: first adopt a newer
 * same-account S3 login, then publish whatever Codex renewed during the run.
 * Both steps are advisory; the run proceeds on the local login and its own
 * result or error is returned unchanged.
 */
export async function withSharedCodexLogin<Result>(
  environment: NodeJS.ProcessEnv,
  run: () => Promise<Result>,
  client?: S3Client,
): Promise<Result> {
  const home =
    environment.CODEX_HOME ?? (environment.HOME ? join(environment.HOME, ".codex") : undefined);

  const target = credentialObject(environment, client);

  if (home && target) {
    const outcome = await adoptNewer(target, home).catch(() => "failed" as const);

    if (!client) {
      target.client.destroy();
    }

    // Fixed vocabulary only: journal-visible, never a token, path or S3 message.
    console.error(`Codex auth adoption: ${outcome}`);
  }

  const writeBack = await CodexAuthWriteBack.start(environment, client);

  try {
    return await run();
  } finally {
    await writeBack.sync();
  }
}

/**
 * Coordinator side, for a local login that is expired or renews before
 * `renewBefore`. First adopt a newer same-account S3 login. If that is still not
 * fresh, renew through Codex CLI starting from the freshest refresh token, then
 * conditionally write the renewal back. Returns the login bytes to use, or
 * undefined; never throws. Without a readable S3 copy nothing is renewed.
 */
export async function refreshCodexLogin(
  codexHome: string,
  current: CodexLogin,
  renewBefore: number,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<Buffer | undefined> {
  const target = credentialObject(environment, undefined);

  if (!target) {
    return undefined;
  }

  try {
    const remote = await readRemote(target);

    if (!remote.login || remote.login.accountId !== current.accountId) {
      return undefined;
    }

    let latest = current;
    let installed: Buffer | undefined;

    if (
      remote.login.expiresAt > current.expiresAt &&
      (await installLogin(codexHome, remote.bytes, remote.login))
    ) {
      latest = remote.login;
      installed = remote.bytes;
    }

    if (latest.expiresAt > renewBefore) {
      return installed;
    }

    await renewOnce(codexHome, environment);
    const local = await readOwned(join(codexHome, "auth.json"));
    const renewed = parseCodexLogin(local);

    if (
      !usable(renewed) ||
      renewed.accountId !== current.accountId ||
      renewed.expiresAt <= latest.expiresAt
    ) {
      return installed;
    }

    // Advisory: the renewal is used locally even if publication fails.
    await publishNewer(target, local, renewed).catch(() => "failed");

    return local;
  } catch {
    return undefined;
  } finally {
    target.client.destroy();
  }
}
