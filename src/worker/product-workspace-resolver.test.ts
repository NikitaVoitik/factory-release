import { describe, expect, it } from "vitest";
import { SOFTWARE_REPOSITORIES } from "../tasks/repositories.ts";
import type { QaSourceRepository } from "./git-repository.ts";
import { ProductWorkspaceResolver } from "./product-workspace-resolver.ts";

describe("ProductWorkspaceResolver", () => {
  it("prepares every approved repository clean at main without selecting PR branches", async () => {
    const repositories = {
      client: new RecordingRepository("client"),
      server: new RecordingRepository("server"),
      parser: new RecordingRepository("parser"),
      "social-data-package": new RecordingRepository("social-data-package"),
      admin_pannel: new RecordingRepository("admin_pannel"),
      extension: new RecordingRepository("extension"),
      signaling: new RecordingRepository("signaling"),
      lambdas: new RecordingRepository("lambdas"),
      viral_scraper: new RecordingRepository("viral_scraper"),
      "product-landing": new RecordingRepository("product-landing"),
    };

    const resolver = new ProductWorkspaceResolver(repositories);

    const prepared = await resolver.prepare();

    expect(prepared.agentPath).toBe("/workspaces");
    expect(Object.keys(prepared.repositories)).toEqual(SOFTWARE_REPOSITORIES);
    expect(SOFTWARE_REPOSITORIES.map((name) => repositories[name].cleanMainCalls)).toEqual(
      Array.from({ length: SOFTWARE_REPOSITORIES.length }, () => 1),
    );
    expect(SOFTWARE_REPOSITORIES.map((name) => repositories[name].prepareCalls)).toEqual(
      Array.from({ length: SOFTWARE_REPOSITORIES.length }, () => 0),
    );
  });
});

class RecordingRepository implements QaSourceRepository {
  readonly name: string;
  cleanMainCalls = 0;
  prepareCalls = 0;

  constructor(name: string) {
    this.name = name;
  }

  async prepareCleanMain() {
    this.cleanMainCalls += 1;

    return { branch: "main", path: `/workspaces/${this.name}` };
  }

  async prepareBase() {
    this.prepareCalls += 1;

    return { branch: "factory/task-1", path: `/workspaces/${this.name}` };
  }

  async prepare() {
    this.prepareCalls += 1;

    return { branch: "factory/task-1", path: `/workspaces/${this.name}` };
  }
}
