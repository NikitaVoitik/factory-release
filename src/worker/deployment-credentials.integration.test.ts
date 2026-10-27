import { execFile } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { expect, test } from "vitest";

// The existing private S3 publisher must accept the new credential object while
// refusing malformed/ambiguous mappings. It must never echo credential bytes.
test.each([
  "valid",
  "duplicate",
  "wrong-host",
  "unknown-field",
  "missing-token",
  "extra-target-field",
])(
  "private deployment credential validation handles %s without printing values",
  async (scenario) => {
    const root = await mkdtemp(join(tmpdir(), "deployment-credentials-"));
    const secret = "SYNTHETIC_PROVIDER_KEY_DO_NOT_PRINT";

    const target = {
      repository: "client",
      provider: "vercel",
      projectId: "prj_product",
      hostname: "staging.example.com",
      gitRepository: "example-deploy-org/example-org-client",
    };

    const config = {
      vercelToken: secret,
      renderToken: secret,
      targets: [
        target,
        ...["server", "parser", "social-data-package", "signaling"].map((repository) => ({
          repository,
          provider: "render",
          serviceId: `srv_${repository}`,
          gitRepository: `example-org/${repository}`,
        })),
      ],
    };

    const value =
      scenario === "duplicate"
        ? { ...config, targets: [target, target] }
        : scenario === "wrong-host"
          ? { ...config, targets: [{ ...target, hostname: "https://attacker.example/path" }] }
          : scenario === "unknown-field"
            ? { ...config, url: "https://attacker.example" }
            : scenario === "missing-token"
              ? { targets: [target] }
              : scenario === "extra-target-field"
                ? { ...config, targets: [{ ...target, method: "POST" }] }
                : config;

    try {
      const source = join(root, "config.json");
      await writeFile(source, JSON.stringify(value), { mode: 0o600 });

      const code =
        'import importlib.util,sys,pathlib; spec=importlib.util.spec_from_file_location("credentials",sys.argv[1]); m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)\ntry:\n m.validate("worker/deployments.json",pathlib.Path(sys.argv[2]).read_bytes()); print("accepted")\nexcept m.CredentialError:\n print("rejected")';

      const result = await promisify(execFile)("python3", [
        "-c",
        code,
        resolve("tools/factory_credentials.py"),
        source,
      ]);

      expect(result.stdout.trim()).toBe(scenario === "valid" ? "accepted" : "rejected");
      expect(result.stdout + result.stderr).not.toContain(secret);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
