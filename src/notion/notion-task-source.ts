import * as v from "valibot";
import { TASK_INPUT_SCHEMA, type TaskInput } from "../tasks/task-input.ts";

const NOTION_VERSION = "2025-09-03";

const RICH_TEXT_SCHEMA = v.object({
  plain_text: v.string(),
});

const PAGE_PROPERTY_SCHEMA = v.object({
  type: v.string(),
  title: v.optional(v.array(RICH_TEXT_SCHEMA)),
  rich_text: v.optional(v.array(RICH_TEXT_SCHEMA)),
  select: v.optional(v.nullable(v.object({ name: v.string() }))),
  multi_select: v.optional(v.array(v.object({ name: v.string() }))),
  relation: v.optional(v.array(v.object({ id: v.string() }))),
});

const PAGE_SCHEMA = v.object({
  id: v.string(),
  properties: v.record(v.string(), PAGE_PROPERTY_SCHEMA),
});

const BLOCK_SCHEMA = v.object({
  id: v.string(),
  type: v.string(),
  has_children: v.boolean(),
  paragraph: v.optional(v.object({ rich_text: v.array(RICH_TEXT_SCHEMA) })),
  heading_1: v.optional(v.object({ rich_text: v.array(RICH_TEXT_SCHEMA) })),
  heading_2: v.optional(v.object({ rich_text: v.array(RICH_TEXT_SCHEMA) })),
  heading_3: v.optional(v.object({ rich_text: v.array(RICH_TEXT_SCHEMA) })),
  bulleted_list_item: v.optional(v.object({ rich_text: v.array(RICH_TEXT_SCHEMA) })),
  numbered_list_item: v.optional(v.object({ rich_text: v.array(RICH_TEXT_SCHEMA) })),
  quote: v.optional(v.object({ rich_text: v.array(RICH_TEXT_SCHEMA) })),
  code: v.optional(
    v.object({
      rich_text: v.array(RICH_TEXT_SCHEMA),
      language: v.string(),
    }),
  ),
});

const BLOCK_PAGE_SCHEMA = v.object({
  results: v.array(BLOCK_SCHEMA),
  has_more: v.boolean(),
  next_cursor: v.nullable(v.string()),
});

type NotionPage = v.InferOutput<typeof PAGE_SCHEMA>;

type NotionBlock = v.InferOutput<typeof BLOCK_SCHEMA>;

type PageProperty = v.InferOutput<typeof PAGE_PROPERTY_SCHEMA>;

export interface NotionTaskSource {
  fetchTask(pageUrl: string): Promise<TaskInput>;
}

export type NotionTaskStatus = "Prepped" | "QA Passed" | "QA Failed";

export interface NotionTaskStatusSink {
  updateStatus(pageId: string, status: NotionTaskStatus): Promise<void>;
}

export class NotionApiTaskSource implements NotionTaskSource {
  private readonly token: string;
  private readonly fetch: typeof fetch;

  constructor(token: string, fetchImplementation: typeof fetch = fetch) {
    this.token = token;
    this.fetch = fetchImplementation;
  }

  async fetchTask(pageUrl: string): Promise<TaskInput> {
    const pageId = notionPageId(pageUrl);

    const page = v.parse(
      v.pipe(v.string(), v.parseJson(), PAGE_SCHEMA),
      await this.request(`/v1/pages/${pageId}`),
    );

    const relatedPullRequests = relation(page, "GitHub Pull Requests");

    if (relatedPullRequests.length > 0) {
      throw new Error(
        "Notion tasks with connected pull requests are not supported until their schema is mapped",
      );
    }

    const description = await this.readPageMarkdown(page.id);

    return v.parse(TASK_INPUT_SCHEMA, {
      source: "notion",
      sourceId: page.id,
      title: title(page, "Task"),
      summary: optionalRichText(page, "Summary"),
      description,
      complexity: selected(page, "Complexity"),
      side: optionalSelected(page, "Side"),
      taskTypes: multiSelected(page, "Type of task "),
    });
  }

  async updateStatus(pageId: string, status: NotionTaskStatus): Promise<void> {
    await this.request(`/v1/pages/${encodeURIComponent(pageId)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        properties: {
          Status: {
            status: { name: status },
          },
        },
      }),
    });
  }

  private async readPageMarkdown(pageId: string): Promise<string> {
    const blocks = await this.readChildren(pageId);

    const rendered = await Promise.all(
      blocks.map(async (block) => {
        const ownText = renderBlock(block);
        const children = block.has_children ? await this.readPageMarkdown(block.id) : "";

        return [ownText, children].filter(Boolean).join("\n");
      }),
    );

    const markdown = rendered.filter(Boolean).join("\n\n").trim();

    if (!markdown) {
      throw new Error("Notion task description is empty");
    }

    return markdown;
  }

  private async readChildren(
    blockId: string,
    cursor: string | null = null,
  ): Promise<readonly NotionBlock[]> {
    const query = cursor ? `?start_cursor=${encodeURIComponent(cursor)}` : "";

    const page = v.parse(
      v.pipe(v.string(), v.parseJson(), BLOCK_PAGE_SCHEMA),
      await this.request(`/v1/blocks/${blockId}/children${query}`),
    );

    if (!page.has_more) {
      return page.results;
    }

    if (!page.next_cursor) {
      throw new Error("Notion returned a paginated block response without a cursor");
    }

    return [...page.results, ...(await this.readChildren(blockId, page.next_cursor))];
  }

  private async request(path: string, init: RequestInit = {}): Promise<string> {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${this.token}`);
    headers.set("notion-version", NOTION_VERSION);

    const response = await this.fetch(`https://api.notion.com${path}`, {
      ...init,
      headers,
      signal: init.signal ?? AbortSignal.timeout(30_000),
    });

    if (!response.ok) {
      throw new Error(`Notion returned ${response.status} for ${path}`);
    }

    return response.text();
  }
}

export function notionPageId(pageUrl: string): string {
  const url = new URL(pageUrl);
  const match = /([a-f0-9]{32})(?:$|[?#])/iu.exec(`${url.pathname}${url.search}${url.hash}`);

  if (!match?.[1]) {
    throw new Error("Notion task URL does not contain a page ID");
  }

  return match[1].replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/u, "$1-$2-$3-$4-$5");
}

function property(page: NotionPage, name: string): PageProperty {
  const value = page.properties[name];

  if (!value) {
    throw new Error(`Notion task is missing the ${name} property`);
  }

  return value;
}

function title(page: NotionPage, name: string): string {
  const value = property(page, name);

  if (value.type !== "title" || !value.title) {
    throw new Error(`Notion ${name} property must be a title`);
  }

  return requiredText(value.title, name);
}

function optionalRichText(page: NotionPage, name: string): string | undefined {
  const value = property(page, name);

  if (value.type !== "rich_text" || !value.rich_text) {
    throw new Error(`Notion ${name} property must be rich text`);
  }

  return text(value.rich_text) || undefined;
}

function selected(page: NotionPage, name: string): string {
  const value = optionalSelected(page, name);

  if (!value) {
    throw new Error(`Notion ${name} property must be selected`);
  }

  return value;
}

function optionalSelected(page: NotionPage, name: string): string | undefined {
  const value = property(page, name);

  if (value.type !== "select" || value.select === undefined) {
    throw new Error(`Notion ${name} property must be a select`);
  }

  return value.select?.name;
}

function multiSelected(page: NotionPage, name: string): readonly string[] {
  const value = property(page, name);

  if (value.type !== "multi_select" || !value.multi_select) {
    throw new Error(`Notion ${name} property must be a multi-select`);
  }

  return value.multi_select.map((option) => option.name);
}

function relation(page: NotionPage, name: string): readonly { readonly id: string }[] {
  const value = property(page, name);

  if (value.type !== "relation" || !value.relation) {
    throw new Error(`Notion ${name} property must be a relation`);
  }

  return value.relation;
}

function requiredText(richText: readonly { readonly plain_text: string }[], name: string): string {
  const value = text(richText);

  if (!value) {
    throw new Error(`Notion ${name} property is empty`);
  }

  return value;
}

function text(richText: readonly { readonly plain_text: string }[]): string {
  return richText.map((item) => item.plain_text).join("");
}

function renderBlock(block: NotionBlock): string {
  switch (block.type) {
    case "heading_1":
      return `# ${text(block.heading_1?.rich_text ?? [])}`;
    case "heading_2":
      return `## ${text(block.heading_2?.rich_text ?? [])}`;
    case "heading_3":
      return `### ${text(block.heading_3?.rich_text ?? [])}`;
    case "bulleted_list_item":
      return `- ${text(block.bulleted_list_item?.rich_text ?? [])}`;
    case "numbered_list_item":
      return `1. ${text(block.numbered_list_item?.rich_text ?? [])}`;
    case "quote":
      return `> ${text(block.quote?.rich_text ?? [])}`;
    case "code":
      return `\`\`\`${block.code?.language ?? ""}\n${text(block.code?.rich_text ?? [])}\n\`\`\``;
    case "paragraph":
      return text(block.paragraph?.rich_text ?? []);
    default:
      return "";
  }
}
