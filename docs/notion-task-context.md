# Notion discussion context in task snapshots

The Notion importer includes the page body and every API-visible unresolved comment
on the task page and its descendant blocks in the canonical task description.
That description is persisted with the task and frozen worker request, so structured
QA receives it on fresh starts and resumed turns without relying on an agent to
discover discussions manually. The shared importer also supplies this context to
software work originating from the same Notion task.

## What is retained

- Complete comment text, including factory comments; no author or relevance filter.
- Comment, discussion, parent block and author identifiers, creation/edit times,
  and display names when Notion supplies them.
- Rich-text link references and attachment references supplied by Notion.
  Attachments are not downloaded; temporary attachment URLs can expire.
- Chronological ordering with a comment-ID tie-breaker.

Comments are task context, not permission to bypass the invocation's tools,
scope, evidence requirements or completion contracts. Previous factory verdicts
remain historical evidence.

## Completeness and freshness

The integration needs **Read comments** capability and access to the task page.
Each page/block discussion is paginated at 100 comments per request. A failed,
malformed, explicitly incomplete or nonadvancing read fails task intake rather
than admitting QA with silently missing discussion. More than ten comment pages
on one target also fails explicitly; nothing is silently truncated.

Requests share provider pacing within the Notion source; HTTP rejection is not
automatically retried. Existing Retry-After handling remains authoritative.

Each task import/refresh fetches the discussions again. This is an intake
snapshot, not a live feed: an already-frozen worker request does not change when
someone adds a comment. Automatic retries retain their frozen context; use a
fresh task intake to incorporate later comments. Existing historical snapshots
are not rewritten.

Notion's list API returns unresolved comments only. Resolved discussions,
unshared pages and comments unavailable through the integration cannot be
claimed as included.

## Repeatable offline proof

```sh
pnpm exec vitest run src/notion/notion-task-source.test.ts \
  src/worker/qa-session-executor.integration.test.ts
```

The importer tests exercise pagination, nested/unsupported blocks, refreshing,
metadata/link/attachment preservation and refusal of incomplete context.
The native fixture runs the real importer and SQLite admission/request owners,
then verifies the comments in the synthetic CLI's received prompt on both a
fresh structured turn and a resumed conversation.

Synthetic receipts are written to `test-results/notion-qa-context/explicit.json`
and `test-results/notion-qa-context/home-fallback.json`. They include the source
snapshot digest and delivery assertions, not real user content. No live Notion,
GitHub, provider or deployed worker is contacted.

Sources:

- [Notion: list comments](https://developers.notion.com/reference/list-comments)
- [Notion: working with comments](https://developers.notion.com/guides/data-apis/working-with-comments)
- [Notion: request limits](https://developers.notion.com/reference/request-limits)
