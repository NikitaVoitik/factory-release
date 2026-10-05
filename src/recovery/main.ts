import { runRecoveryCli } from "./operator-cli.ts";

try {
  await runRecoveryCli(process.argv.slice(2), (line) => {
    process.stdout.write(line + "\n");
  });
} catch (error) {
  // Unexpected configuration failures must also remain private.
  const message =
    error instanceof Error &&
    (error.message ===
      "Recovery preflight refused; use --identity <public-pins.json> (--plan|--execute)" ||
      /^Recovery (?:preflight|fence|inspect|native|stop|mailbox|finalize) refused or uncertain; keep quarantine and maintenance held$/u.test(
        error.message,
      ))
      ? error.message
      : "Recovery refused; inspect stage receipts and keep quarantine and maintenance held";

  process.stderr.write(message + "\n");
  process.exitCode = 1;
}
