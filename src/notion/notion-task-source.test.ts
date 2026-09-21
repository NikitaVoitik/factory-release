import { describe, expect, it } from "vitest";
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
      title: "Repair board loading",
      summary: "Board requests fail",
      description:
        "## Expected behavior\n\nCards load.\n> Preserve board order\n\n# Context\n\n### Checks\n\n- No console errors\n\n1. Open the board\n\n```bash\npnpm test\n```",
      complexity: "S+",
      side: "Front",
      taskTypes: ["Bug", "Improvement"],
    });
    expect(requests).toHaveLength(4);

    for (const request of requests) {
      expect(request.headers.get("authorization")).toBe("Bearer secret-token");
      expect(request.headers.get("notion-version")).toBe("2025-09-03");
    }
  });

  it("updates the task status without exposing the access token in the body", async () => {
    let request: Request | undefined;

    const source = new NotionApiTaskSource("secret-token", async (input, init) => {
      request = new Request(input, init);

      return jsonResponse({});
    });

    await source.updateStatus(PAGE_ID, "QA Failed");

    expect(request?.url).toBe(`https://api.notion.com/v1/pages/${PAGE_ID}`);
    expect(request?.method).toBe("PATCH");
    expect(request?.headers.get("authorization")).toBe("Bearer secret-token");
    await expect(request?.json()).resolves.toEqual({
      properties: {
        Status: {
          status: { name: "QA Failed" },
        },
      },
    });
  });

  it("rejects a task with a connected pull request until its schema is mapped", async () => {
    const source = new NotionApiTaskSource("secret-token", async () =>
      jsonResponse(taskPage([{ id: "pull-request-page" }])),
    );

    await expect(source.fetchTask(PAGE_URL)).rejects.toThrow(
      "Notion tasks with connected pull requests are not supported",
    );
  });

  it("rejects an empty task description", async () => {
    const source = new NotionApiTaskSource("secret-token", async (input) => {
      const url = new Request(input).url;

      return url.includes("/v1/pages/")
        ? jsonResponse(taskPage([]))
        : jsonResponse({ results: [], has_more: false, next_cursor: null });
    });

    await expect(source.fetchTask(PAGE_URL)).rejects.toThrow("Notion task description is empty");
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
    ["Task", { type: "rich_text", title: [{ plain_text: "Task" }] }, "must be a title"],
    ["Task", { type: "title" }, "must be a title"],
    ["Summary", { type: "title", rich_text: [] }, "must be rich text"],
    ["Summary", { type: "rich_text" }, "must be rich text"],
    ["Complexity", { type: "select", select: null }, "must be selected"],
    ["Complexity", { type: "title", select: { name: "S" } }, "must be a select"],
    ["Side", { type: "rich_text", select: null }, "must be a select"],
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
      Side: {
        type: "select",
        select: { name: "Front" },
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
      Summary: page.properties.Summary,
      Complexity: page.properties.Complexity,
      Side: page.properties.Side,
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
