import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";

it("publishes trusted main images independently without weakening the validation job", () => {
  const workflow = readFileSync(".github/workflows/coordinator-image.yml", "utf8");
  const matches = [...workflow.matchAll(/^  ([a-z_-]+):\s*$/gm)];

  const jobs = new Map(
    matches.map((match, index) => [
      match[1],
      workflow.slice(match.index, matches[index + 1]?.index),
    ]),
  );

  const publisher = jobs.get("publish");
  expect(publisher).toBeDefined();
  expect(publisher).toContain("python3 tools/publish-coordinator-image.py");
  expect(publisher).toContain("id-token: write");
  expect(publisher).toContain("REVISION: ${{ github.sha }}");
  expect(publisher).toContain("RUN_ID: ${{ github.run_id }}");
  expect(publisher).toContain("RUN_ATTEMPT: ${{ github.run_attempt }}");
  expect(publisher).toContain('tag="${REVISION}-${RUN_ID}-${RUN_ATTEMPT}"');
  expect(publisher).toContain('--source-image "factory-coordinator:${REVISION}"');
  expect(publisher).toContain('--revision "$REVISION" --registry "$REGISTRY"');
  expect(publisher).toContain('--tag "$tag" --region "$REGION"');
  expect(publisher).toContain("Published coordinator image:");
  expect(publisher).toContain("CI runs independently");
  expect(publisher).toContain("publication is not verification or deployment approval");
  expect(publisher).not.toContain("Verified coordinator image:");
  expect(publisher).not.toMatch(/^\s+needs:/m);
  expect(publisher).not.toContain("pnpm check");
  expect(publisher).not.toContain("playwright test");

  const checkouts = publisher
    ?.split(/^      - /m)
    .filter((step) => step.startsWith("uses: actions/checkout@"));

  expect(checkouts).toHaveLength(1);
  // Default checkout pins the event SHA. A moving branch or different repository
  // would make the published revision label and release digest untrustworthy.
  expect(checkouts?.[0]).not.toMatch(/^\s+(?:ref|repository):/m);

  const guard = publisher?.match(/^    if: (.+)$/m)?.[1];
  expect(guard).toBeDefined();

  // Publication needs the repository's AWS role variable; a repository without it never publishes.
  const role = "arn:aws:iam::123456789012:role/factory-image-publisher";

  for (const [event_name, ref, configuredRole, allowed] of [
    ["push", "refs/heads/main", role, true],
    ["workflow_dispatch", "refs/heads/main", role, true],
    ["pull_request", "refs/pull/4/merge", role, false],
    ["pull_request_target", "refs/heads/main", role, false],
    ["push", "refs/heads/feature", role, false],
    ["push", "refs/tags/main", role, false],
    ["workflow_dispatch", "refs/heads/feature", role, false],
    ["push", "refs/heads/main", "", false],
    ["workflow_dispatch", "refs/heads/main", "", false],
  ] as const) {
    expect(
      runInNewContext(guard ?? "", {
        github: { event_name, ref },
        vars: { AWS_FACTORY_IMAGE_PUBLISH_ROLE_ARN: configuredRole },
      }),
    ).toBe(allowed);
  }

  // Validation jobs depend only on the reuse lookup, which can only skip them by
  // naming a run; publishing never substitutes for any of them.
  const skipGuard = "    if: ${{ !cancelled() && !needs.validated-tree.outputs.run-id }}";

  for (const name of ["checks", "container-boundaries", "container-native", "private-qa-apps"]) {
    const job = jobs.get(name);
    expect(job).toContain("    needs: validated-tree\n" + skipGuard + "\n");
    expect(job).not.toContain("id-token: write");
    expect(job).not.toContain("docker push");
  }

  const checks = jobs.get("checks");
  expect(checks).toContain("pnpm check");

  const boundaries = jobs.get("container-boundaries");
  expect(boundaries).not.toContain("pnpm check");
  expect(boundaries).toContain("tests/api/coordinator-deploy.spec.ts");
  expect(boundaries).toContain("tests/api/worker-https.spec.ts");
  expect(boundaries).toContain("--workers=1 --retries=0");

  const native = jobs.get("container-native");
  expect(native).not.toContain("pnpm check");
  expect(native).toContain("FACTORY_RELEASE_NATIVE_SMOKE=1");
  expect(native).toContain("test_release_validation_native.py");
  expect(native).toContain("FACTORY_RELEASE_USER=");
  // The native proof must preserve Chromium's sandbox and the host-wide
  // namespace restriction, even when Ubuntu requires an executable profile.
  expect(native).toContain("profile factory-ci-chromium");
  expect(native).toContain("apparmor_parser -r /etc/apparmor.d/factory-ci-chromium");
  expect(native).not.toMatch(/apparmor_restrict_unprivileged_userns\s*=\s*0/);
  expect(native).not.toContain("--no-sandbox");

  // Only a successful pull_request run of this workflow may stand in for validation.
  const lookup = jobs.get("validated-tree");
  expect(lookup).toContain("    if: github.event_name == 'push'\n");
  expect(lookup).toContain("actions: read");
  expect(lookup).not.toContain("id-token: write");
  expect(lookup).toContain("name=validated-tree-$tree");
  expect(lookup).toContain(
    'select(.path == ".github/workflows/coordinator-image.yml" and .event == "pull_request" and .conclusion == "success")',
  );

  // Preserve the existing required check even if any parallel job fails or is skipped.
  const gate = jobs.get("container");
  expect(gate).toContain("needs: [validated-tree, checks, container-boundaries, container-native]");
  expect(gate).toContain("if: always()");
  expect(gate).toContain("REUSED_RUN: ${{ needs.validated-tree.outputs.run-id }}");
  expect(gate).toContain("${{ needs.checks.result }}");
  expect(gate).toContain("${{ needs.container-boundaries.result }}");
  expect(gate).toContain("${{ needs.container-native.result }}");
  expect(gate).toContain(
    '[[ "$CHECKS_RESULT" == success && "$BOUNDARIES_RESULT" == success && "$NATIVE_RESULT" == success ]]',
  );
  // The tree is recorded only by pull_request runs, after the gate step passes.
  expect(gate?.indexOf("name: validated-tree-${{ needs.checks.outputs.tree }}")).toBeGreaterThan(
    gate?.indexOf("Require every validation job to pass") ?? Infinity,
  );
  expect(gate?.match(/if: github\.event_name == 'pull_request'/g)).toHaveLength(2);

  // Parallel builds read the shared cache; only one of them writes it.
  for (const [jobName, cacheScope, writesCache] of [
    ["publish", "coordinator-publish", true],
    ["container-boundaries", "coordinator-container", true],
    ["container-native", "coordinator-container", false],
  ] as const) {
    const job = jobs.get(jobName);
    expect(job).toMatch(/uses: docker\/setup-buildx-action@[0-9a-f]{40}/);

    const build = job
      ?.split(/^      - /m)
      .find((step) => step.startsWith("name: Build coordinator image\n"));

    expect(build).toMatch(/uses: docker\/build-push-action@[0-9a-f]{40}/);
    expect(build).toContain("context: .");
    expect(build).toContain("platforms: linux/amd64");
    expect(build).toContain("load: true");
    expect(build).toContain("push: false");
    expect(build).toContain("provenance: false");
    expect(build).toContain("sbom: false");
    expect(build).toContain("tags: factory-coordinator:${{ github.sha }}");
    expect(build).toContain("labels: org.opencontainers.image.revision=${{ github.sha }}");
    expect(build).toContain(`cache-from: type=gha,scope=${cacheScope}`);
    expect(build?.includes(`cache-to: type=gha,mode=max,scope=${cacheScope}`)).toBe(writesCache);
  }
});
