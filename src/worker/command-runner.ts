import { spawn } from "node:child_process";

export interface CommandRunner {
  run(executable: string, args: readonly string[], input: string): Promise<boolean>;
}

export interface OutputCommandRunner extends CommandRunner {
  read(executable: string, args: readonly string[], input: string): Promise<string | null>;
}

export class SpawnCommandRunner implements OutputCommandRunner {
  async run(executable: string, args: readonly string[], input: string): Promise<boolean> {
    const child = spawn(executable, args, {
      stdio: ["pipe", "inherit", "inherit"],
    });

    const resultPromise = new Promise<{
      readonly code: number | null;
      readonly signal: string | null;
    }>((resolve, reject) => {
      child.once("error", reject);
      // A command may finish without consuming stdin; its exit status remains authoritative.
      child.stdin.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EPIPE") {
          reject(error);
        }
      });
      child.once("close", (code, signal) => resolve({ code, signal }));
    });

    child.stdin.end(input);

    const result = await resultPromise;

    return result.code === 0 && result.signal === null;
  }

  async read(executable: string, args: readonly string[], input: string): Promise<string | null> {
    const child = spawn(executable, args, {
      stdio: ["pipe", "pipe", "inherit"],
    });

    const output: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => output.push(chunk));

    const resultPromise = new Promise<{
      readonly code: number | null;
      readonly signal: string | null;
    }>((resolve, reject) => {
      child.once("error", reject);
      // Wait for stdout to close as well, so successful output is fully captured.
      child.stdin.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EPIPE") {
          reject(error);
        }
      });
      child.once("close", (code, signal) => resolve({ code, signal }));
    });

    child.stdin.end(input);

    const result = await resultPromise;

    return result.code === 0 && result.signal === null
      ? Buffer.concat(output).toString("utf8").trim()
      : null;
  }
}
