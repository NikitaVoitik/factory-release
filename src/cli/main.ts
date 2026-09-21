import { readFileSync } from "node:fs";
import { runCli } from "./run-cli.ts";

try {
  await runCli(process.argv.slice(2), {
    apiUrl: process.env.FACTORY_API_URL ?? "http://127.0.0.1:3210",
    fetch,
    readFile: (path) => readFileSync(path, "utf8"),
    write: (output) => process.stdout.write(`${output}\n`),
  });
} catch (error) {
  process.stderr.write(`${String(error)}\n`);
  process.exitCode = 1;
}
