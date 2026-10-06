import { describe, expect, it } from "vitest";
import type { PullRequestBranchSource } from "../github/pull-request-branch-source.ts";
import { NotionApiTaskSource, notionPageId } from "./notion-task-source.ts";

const PAGE_ID = "12345678-1234-1234-1234-123456789abc";

const PAGE_URL = "https://www.notion.so/Repair-board-loading-12345678123412341234123456789abc";

describe("NotionApiTaskSource", () => {
  it("maps a Notion task page and its block content into task input", async () => {
    const requests: Request[] = [];

    const source = new NotionApiTaskSource("secret-token", async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);

      if (request.url.endsWith(`/v1/pages/${PAGE_ID}`)) {
        return jsonResponse(taskPage([]));
      }

      if (request.url.endsWith(`/v1/blocks/${PAGE_ID}/children`)) {
        return jsonResponse({
          results: [
            block("heading", "heading_2", "Expected behavior"),
            block("paragraph", "paragraph", "Cards load.", true),
          ],
          has_more: true,
          next_cursor: "next page",
        });
      }

      if (request.url.endsWith(`/v1/blocks/${PAGE_ID}/children?start_cursor=next%20page`)) {
        return jsonResponse({
          results: [
            block("heading-one", "heading_1", "Context"),
            block("heading-three", "heading_3", "Checks"),
            block("bullet", "bulleted_list_item", "No console errors"),
            block("number", "numbered_list_item", "Open the board"),
            {
              id: "code",
              type: "code",
              has_children: false,
              code: {
                rich_text: [{ plain_text: "pnpm test" }],
                language: "bash",
              },
            },
            block("divider", "divider", ""),
          ],
          has_more: false,
          next_cursor: null,
        });
      }

      if (request.url.endsWith("/v1/blocks/paragraph/children")) {
        return jsonResponse({
          results: [block("quote", "quote", "Preserve board order")],
          has_more: false,
          next_cursor: null,
        });
      }

      return new Response(null, { status: 404 });
    });

    await expect(source.fetchTask(PAGE_URL)).resolves.toEqual({
      source: "notion",
      sourceId: PAGE_ID,
      externalId: "ECM-42",
      title: "Repair board loading",
      summary: "Board requests fail",
      description:
        "## Expected behavior\n\nCards load.\n> Preserve board order\n\n# Context\n\n### Checks\n\n- No console errors\n\n1. Open the board\n\n```bash\npnpm test\n```",
      complexity: "S+",
      taskTypes: ["Bug", "Improvement"],
      pullRequests: [],
      manualQa: false,
    });
    expect(requests).toHaveLength(4);

    for (const request of requests) {
      expect(request.headers.get("authorization")).toBe("Bearer secret-token");
      expect(request.headers.get("notion-version")).toBe("2025-09-03");
    }
  });

  it("paginates a bounded data-source query filtered to exact QA trigger statuses", async () => {
    const queryBodies: string[] = [];

    const source = new NotionApiTaskSource(
      "secret-token",
      async (input, init) => {
        const request = new Request(input, init);

        if (request.url.endsWith("/v1/data_sources/tasks-source/query")) {
          const secondPage = queryBodies.length > 0;
          const body = await request.text();
          queryBodies.push(body);

          if (secondPage) {
            return jsonResponse({ results: [], has_more: false, next_cursor: null });
          }

          return jsonResponse({
            results: [queryPage(PAGE_ID, "2026-05-01T10:00:00.000Z")],
            has_more: true,
            next_cursor: "page 2",
          });
        }

        if (request.url.endsWith(`/v1/pages/${PAGE_ID}`)) {
          return jsonResponse(taskPage([]));
        }

        return jsonResponse({
          results: [block("description", "paragraph", "Description")],
          has_more: false,
          next_cursor: null,
        });
      },
      new RecordingPullRequestBranchSource("unused"),
      "tasks-source",
    );

    await expect(
      source.pollTriggers("2026-05-01T09:00:00.000Z", "2026-05-01T11:00:00.000Z"),
    ).resolves.toMatchObject([
      {
        pageId: PAGE_ID,
        status: "In QA",
        editedAt: "2026-05-01T10:00:00.000Z",
      },
    ]);
    expect(queryBodies).toEqual([
      '{"filter":{"and":[{"or":[{"property":"Status","status":{"equals":"Prepped"}},{"property":"Status","status":{"equals":"In QA"}},{"property":"Status","status":{"equals":"QA Failed"}}]},{"timestamp":"last_edited_time","last_edited_time":{"on_or_after":"2026-05-01T09:00:00.000Z"}},{"timestamp":"last_edited_time","last_edited_time":{"on_or_before":"2026-05-01T11:00:00.000Z"}}]},"sorts":[{"timestamp":"last_edited_time","direction":"ascending"}]}',
      '{"filter":{"and":[{"or":[{"property":"Status","status":{"equals":"Prepped"}},{"property":"Status","status":{"equals":"In QA"}},{"property":"Status","status":{"equals":"QA Failed"}}]},{"timestamp":"last_edited_time","last_edited_time":{"on_or_after":"2026-05-01T09:00:00.000Z"}},{"timestamp":"last_edited_time","last_edited_time":{"on_or_before":"2026-05-01T11:00:00.000Z"}}]},"sorts":[{"timestamp":"last_edited_time","direction":"ascending"}],"start_cursor":"page 2"}',
    ]);
  });

  it.each(["QA Failed", "In review"] as const)(
    "updates the task status to %s without exposing the access token in the body",
    async (status) => {
      let request: Request | undefined;

      const source = new NotionApiTaskSource("secret-token", async (input, init) => {
        request = new Request(input, init);

        return jsonResponse({});
      });

      await source.updateStatus(PAGE_ID, status);

      expect(request?.url).toBe(`https://api.notion.com/v1/pages/${PAGE_ID}`);
      expect(request?.method).toBe("PATCH");
      expect(request?.headers.get("authorization")).toBe("Bearer secret-token");
      await expect(request?.json()).resolves.toEqual({
        properties: {
          Status: {
            status: { name: status },
          },
        },
      });
    },
  );

  it("suppresses requests until Notion Retry-After expires without retrying", async () => {
    let now = Date.parse("2026-05-01T10:00:00.000Z");
    let requests = 0;

    const source = new NotionApiTaskSource(
      "secret-token",
      async () => {
        requests += 1;

        return new Response(null, {
          status: 429,
          headers: { "retry-after": "15" },
        });
      },
      new RecordingPullRequestBranchSource("unused"),
      "tasks-source",
      () => now,
    );

    await expect(
      source.pollTriggers("2026-05-01T09:00:00.000Z", "2026-05-01T10:00:00.000Z"),
    ).rejects.toThrow("Notion returned 429");
    await expect(
      source.pollTriggers("2026-05-01T09:00:00.000Z", "2026-05-01T10:00:01.000Z"),
    ).rejects.toThrow("rate limited until 2026-05-01T10:00:15.000Z");
    expect(requests).toBe(1);

    now += 15_000;
    await expect(
      source.pollTriggers("2026-05-01T09:00:00.000Z", "2026-05-01T10:00:15.000Z"),
    ).rejects.toThrow("Notion returned 429");
    expect(requests).toBe(2);
  });

  it("honors an HTTP-date Retry-After and falls back conservatively when it is absent", async () => {
    const now = Date.parse("2026-05-01T10:00:00.000Z");
    const retryAt = "Fri, 01 May 2026 10:00:20 GMT";

    const dated = new NotionApiTaskSource(
      "secret-token",
      async () =>
        new Response(null, {
          status: 429,
          headers: { "retry-after": retryAt },
        }),
      new RecordingPullRequestBranchSource("unused"),
      "tasks-source",
      () => now,
    );

    const fallback = new NotionApiTaskSource(
      "secret-token",
      async () => new Response(null, { status: 429 }),
      new RecordingPullRequestBranchSource("unused"),
      "tasks-source",
      () => now,
    );

    await expect(
      dated.pollTriggers("2026-05-01T09:00:00.000Z", "2026-05-01T10:00:00.000Z"),
    ).rejects.toThrow("Notion returned 429");
    await expect(
      dated.pollTriggers("2026-05-01T09:00:00.000Z", "2026-05-01T10:00:01.000Z"),
    ).rejects.toThrow("rate limited until 2026-05-01T10:00:20.000Z");

    await expect(
      fallback.pollTriggers("2026-05-01T09:00:00.000Z", "2026-05-01T10:00:00.000Z"),
    ).rejects.toThrow("Notion returned 429");
    await expect(
      fallback.pollTriggers("2026-05-01T09:00:00.000Z", "2026-05-01T10:00:01.000Z"),
    ).rejects.toThrow("rate limited until 2026-05-01T10:00:30.000Z");
  });

  it("continues from the latest linked pull request branch without inspecting its state", async () => {
    const branchSource = new RecordingPullRequestBranchSource("fix/latest");

    const source = new NotionApiTaskSource(
      "secret-token",
      async (input) => {
        const url = new Request(input).url;

        if (url.endsWith(`/v1/pages/${PAGE_ID}`)) {
          return jsonResponse(
            taskPage([{ id: "newer-pull-request" }, { id: "older-pull-request" }]),
          );
        }

        if (url.endsWith("/v1/pages/newer-pull-request")) {
          return jsonResponse(
            pullRequestPage(
              "newer-pull-request",
              "2026-02-03T04:05:06.000Z",
              "https://github.com/example-org/client/pull/42",
            ),
          );
        }

        if (url.endsWith("/v1/pages/older-pull-request")) {
          return jsonResponse(
            pullRequestPage(
              "older-pull-request",
              "2026-01-02T03:04:05.000Z",
              "https://github.com/example-org/client/pull/41",
            ),
          );
        }

        return jsonResponse({
          results: [block("paragraph", "paragraph", "Description")],
          has_more: false,
          next_cursor: null,
        });
      },
      branchSource,
    );

    await expect(source.fetchTask(PAGE_URL)).resolves.toMatchObject({
      pullRequests: [
        {
          repository: "client",
          branch: "fix/latest",
          url: "https://github.com/example-org/client/pull/41",
        },
        {
          repository: "client",
          branch: "fix/latest",
          url: "https://github.com/example-org/client/pull/42",
        },
      ],
    });
    expect(branchSource.urls).toEqual([
      "https://github.com/example-org/client/pull/41",
      "https://github.com/example-org/client/pull/42",
    ]);
  });

  it("loads every page of a paginated pull request relation", async () => {
    const branchSource = new RecordingPullRequestBranchSource("fix/paginated");

    const source = new NotionApiTaskSource(
      "secret-token",
      async (input) => {
        const url = new Request(input).url;

        if (url.endsWith(`/v1/pages/${PAGE_ID}`)) {
          return jsonResponse(
            taskPageWithProperty("GitHub Pull Requests", {
              id: "pull requests",
              type: "relation",
              relation: [{ id: "oldest-pull-request" }],
              has_more: true,
            }),
          );
        }

        if (url.endsWith(`/v1/pages/${PAGE_ID}/properties/pull%20requests`)) {
          return jsonResponse({
            results: [{ type: "relation", relation: { id: "middle-pull-request" } }],
            has_more: true,
            next_cursor: "next page",
          });
        }

        if (
          url.endsWith(`/v1/pages/${PAGE_ID}/properties/pull%20requests?start_cursor=next%20page`)
        ) {
          return jsonResponse({
            results: [{ type: "relation", relation: { id: "latest-pull-request" } }],
            has_more: false,
            next_cursor: null,
          });
        }

        if (url.includes("/v1/pages/") && !url.includes("/properties/")) {
          const id = url.split("/").at(-1) ?? "";

          const dates = new Map([
            ["oldest-pull-request", "2026-01-01T00:00:00.000Z"],
            ["middle-pull-request", "2026-02-01T00:00:00.000Z"],
            ["latest-pull-request", "2026-03-01T00:00:00.000Z"],
          ]);

          const numbers = new Map([
            ["oldest-pull-request", "1"],
            ["middle-pull-request", "2"],
            ["latest-pull-request", "3"],
          ]);

          return jsonResponse(
            pullRequestPage(
              id,
              dates.get(id) ?? "",
              `https://github.com/example-org/client/pull/${numbers.get(id) ?? "0"}`,
            ),
          );
        }

        return jsonResponse({
          results: [block("paragraph", "paragraph", "Description")],
          has_more: false,
          next_cursor: null,
        });
      },
      branchSource,
    );

    await expect(source.fetchTask(PAGE_URL)).resolves.toMatchObject({
      pullRequests: [
        {
          repository: "client",
          branch: "fix/paginated",
          url: "https://github.com/example-org/client/pull/1",
        },
        {
          repository: "client",
          branch: "fix/paginated",
          url: "https://github.com/example-org/client/pull/2",
        },
        {
          repository: "client",
          branch: "fix/paginated",
          url: "https://github.com/example-org/client/pull/3",
        },
      ],
    });
    expect(branchSource.urls).toEqual([
      "https://github.com/example-org/client/pull/1",
      "https://github.com/example-org/client/pull/2",
      "https://github.com/example-org/client/pull/3",
    ]);
  });

  it("uses the task summary when unsupported blocks produce no description", async () => {
    const source = new NotionApiTaskSource("secret-token", async (input) => {
      const url = new Request(input).url;

      return url.includes("/v1/pages/")
        ? jsonResponse(taskPage([]))
        : jsonResponse({ results: [], has_more: false, next_cursor: null });
    });

    await expect(source.fetchTask(PAGE_URL)).resolves.toMatchObject({
      description: "Board requests fail",
    });
  });

  it("uses the task title when unsupported blocks and the summary are empty", async () => {
    const source = new NotionApiTaskSource("secret-token", async (input) => {
      const url = new Request(input).url;

      return url.includes("/v1/pages/")
        ? jsonResponse(
            taskPageWithProperty("Summary", {
              type: "rich_text",
              rich_text: [],
            }),
          )
        : jsonResponse({
            results: [block("unsupported", "unsupported", "")],
            has_more: false,
            next_cursor: null,
          });
    });

    await expect(source.fetchTask(PAGE_URL)).resolves.toMatchObject({
      description: "Repair board loading",
    });
  });

  it("ignores empty nested content when the task has a description", async () => {
    const source = new NotionApiTaskSource("secret-token", async (input) => {
      const url = new Request(input).url;

      if (url.includes("/v1/pages/")) {
        return jsonResponse(taskPage([]));
      }

      if (url.endsWith(`/v1/blocks/${PAGE_ID}/children`)) {
        return jsonResponse({
          results: [block("paragraph", "paragraph", "Description", true)],
          has_more: false,
          next_cursor: null,
        });
      }

      return jsonResponse({
        results: [block("unsupported-child", "divider", "")],
        has_more: false,
        next_cursor: null,
      });
    });

    await expect(source.fetchTask(PAGE_URL)).resolves.toMatchObject({
      description: "Description",
    });
  });

  it("rejects pagination without a continuation cursor", async () => {
    const source = new NotionApiTaskSource("secret-token", async (input) => {
      const url = new Request(input).url;

      return url.includes("/v1/pages/")
        ? jsonResponse(taskPage([]))
        : jsonResponse({ results: [], has_more: true, next_cursor: null });
    });

    await expect(source.fetchTask(PAGE_URL)).rejects.toThrow(
      "Notion returned a paginated block response without a cursor",
    );
  });

  it.each([
    [
      "Task ID",
      { type: "unique_id", unique_id: { prefix: null, number: 42 } },
      "must be a prefixed unique ID",
    ],
    ["Task", { type: "rich_text", title: [{ plain_text: "Task" }] }, "must be a title"],
    ["Task", { type: "title" }, "must be a title"],
    ["Summary", { type: "title", rich_text: [] }, "must be rich text"],
    ["Summary", { type: "rich_text" }, "must be rich text"],
    ["Complexity", { type: "select", select: null }, "must be selected"],
    ["Complexity", { type: "title", select: { name: "S" } }, "must be a select"],
    ["Type of task ", { type: "title", multi_select: [] }, "must be a multi-select"],
    ["GitHub Pull Requests", { type: "title", relation: [] }, "must be a relation"],
  ])("rejects invalid %s property data", async (name, replacement, expected) => {
    const source = sourceForPage(taskPageWithProperty(name, replacement));

    await expect(source.fetchTask(PAGE_URL)).rejects.toThrow(expected);
  });

  it("rejects a missing property and an empty task title", async () => {
    await expect(sourceForPage(taskPageWithoutTask()).fetchTask(PAGE_URL)).rejects.toThrow(
      "missing the Task property",
    );
    await expect(
      sourceForPage(taskPageWithProperty("Task", { type: "title", title: [] })).fetchTask(PAGE_URL),
    ).rejects.toThrow("Task property is empty");
  });

  it("reports a failed Notion request without persisting its response body", async () => {
    const source = new NotionApiTaskSource(
      "secret-token",
      async () => new Response("private page content", { status: 403 }),
    );

    await expect(source.fetchTask(PAGE_URL)).rejects.toThrow(
      `Notion returned 403 for /v1/pages/${PAGE_ID}`,
    );
  });
});

describe("notionPageId", () => {
  it.each([
    [PAGE_URL, PAGE_ID],
    [`https://notion.site/${PAGE_ID.replaceAll("-", "")}?view=board`, PAGE_ID],
  ])("extracts a normalized page ID from %s", (url, expected) => {
    expect(notionPageId(url)).toBe(expected);
  });

  it("rejects a URL without a page ID", () => {
    expect(() => notionPageId("https://www.notion.so/no-page-id")).toThrow(
      "Notion task URL does not contain a page ID",
    );
    expect(() =>
      notionPageId(`https://www.notion.so/task-${PAGE_ID.replaceAll("-", "")}trailing`),
    ).toThrow("Notion task URL does not contain a page ID");
  });
});

function taskPage(pullRequests: readonly { readonly id: string }[]) {
  return {
    id: PAGE_ID,
    properties: {
      "Task ID": {
        type: "unique_id",
        unique_id: { prefix: "ECM", number: 42 },
      },
      Task: {
        type: "title",
        title: [{ plain_text: "Repair board" }, { plain_text: " loading" }],
      },
      Summary: {
        type: "rich_text",
        rich_text: [{ plain_text: "Board requests fail" }],
      },
      Complexity: {
        type: "select",
        select: { name: "S+" },
      },
      "Type of task ": {
        type: "multi_select",
        multi_select: [{ name: "Bug" }, { name: "Improvement" }],
      },
      "GitHub Pull Requests": {
        type: "relation",
        relation: pullRequests,
      },
      Status: {
        type: "status",
        status: { name: "Front" },
      },
    },
  };
}

function queryPage(id: string, editedAt: string) {
  const page = {
    ...taskPage([]),
    id,
    last_edited_time: editedAt,
    url: PAGE_URL,
  };

  page.properties.Status = { type: "status", status: { name: "In QA" } };

  return page;
}

function pullRequestPage(id: string, createdAt: string, url: string) {
  return {
    id,
    properties: {
      "Created At": {
        type: "date",
        date: { start: createdAt },
      },
      _external_object_url: {
        type: "url",
        url,
      },
    },
  };
}

function taskPageWithProperty(name: string, replacement: JsonFixture): JsonFixture {
  const page = taskPage([]);

  return {
    ...page,
    properties: {
      ...page.properties,
      [name]: replacement,
    },
  };
}

function taskPageWithoutTask(): JsonFixture {
  const page = taskPage([]);

  return {
    id: page.id,
    properties: {
      "Task ID": page.properties["Task ID"],
      Summary: page.properties.Summary,
      Complexity: page.properties.Complexity,
      "Type of task ": page.properties["Type of task "],
      "GitHub Pull Requests": page.properties["GitHub Pull Requests"],
    },
  };
}

function sourceForPage(page: JsonFixture): NotionApiTaskSource {
  return new NotionApiTaskSource("secret-token", async (input) => {
    const url = new Request(input).url;

    return url.includes("/v1/pages/")
      ? jsonResponse(page)
      : jsonResponse({
          results: [block("paragraph", "paragraph", "Description")],
          has_more: false,
          next_cursor: null,
        });
  });
}

function block(id: string, type: string, content: string, hasChildren = false) {
  return {
    id,
    type,
    has_children: hasChildren,
    [type]: {
      rich_text: [{ plain_text: content }],
    },
  };
}

// The provider may split rich text, but visible labels and their exact targets
// jointly identify an attempt. Plaintext alone must never acknowledge a link.
it.each(["read", "post"] as const)(
  "QA comment %s corroborates labelled links, not just visible text",
  async (operation) => {
    const expected = [
      { type: "text" as const, text: { content: "QA: Blocked\n" } },
      {
        type: "text" as const,
        text: {
          content: "View QA report",
          link: { url: "https://evidence.example/a/report.html" },
        },
      },
    ];

    let target: string | null = "https://evidence.example/b/report.html";
    const requests: Request[] = [];

    const source = new NotionApiTaskSource("synthetic-token", async (_url, init) => {
      if (init?.body) {
        requests.push(new Request("https://api.notion.com/v1/comments", init));
      }

      const comment = {
        id: "comment",
        rich_text: [
          { plain_text: "QA: Blocked\n" },
          { plain_text: "View QA ", text: { link: target ? { url: target } : null } },
          { plain_text: "report", text: { link: target ? { url: target } : null } },
        ],
      };

      return Response.json(
        operation === "read" ? { results: [comment], has_more: false, next_cursor: null } : comment,
      );
    });

    for (const wrongTarget of ["https://evidence.example/b/report.html", null]) {
      target = wrongTarget;

      if (operation === "read") {
        // eslint-disable-next-line no-await-in-loop, vitest/no-conditional-expect -- table selects GET's boolean contract versus POST's rejection contract
        expect(await source.hasExactQaEvidenceComment("page", expected)).toBe(false);
      } else {
        // eslint-disable-next-line no-await-in-loop, vitest/no-conditional-expect -- table selects GET's boolean contract versus POST's rejection contract
        await expect(source.postQaEvidenceComment("page", expected)).rejects.toThrow(
          "Notion did not acknowledge the exact QA evidence comment",
        );
      }
    }

    target = "https://evidence.example/a/report.html";

    if (operation === "read") {
      // eslint-disable-next-line vitest/no-conditional-expect -- this table row exercises GET's acknowledgement contract
      expect(await source.hasExactQaEvidenceComment("page", expected)).toBe(true);
    } else {
      await source.postQaEvidenceComment("page", expected);
      // eslint-disable-next-line vitest/no-conditional-expect -- only POST has an outbound body to validate
      expect(await requests.at(-1)?.json()).toEqual({
        parent: { page_id: "page" },
        rich_text: expected,
      });
    }
  },
);

type JsonFixture =
  | null
  | boolean
  | number
  | string
  | readonly JsonFixture[]
  | { readonly [key: string]: JsonFixture };

function jsonResponse(body: JsonFixture): Response {
  return Response.json(body);
}

class RecordingPullRequestBranchSource implements PullRequestBranchSource {
  readonly urls: string[] = [];

  private readonly branch: string;

  constructor(branch: string) {
    this.branch = branch;
  }

  async branchFor(pullRequestUrl: string): Promise<string> {
    this.urls.push(pullRequestUrl);

    return this.branch;
  }
}
