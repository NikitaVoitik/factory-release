# Factory client

This directory owns the Next.js operator console served from the coordinator host. Follow the repository's root rules.
This slice contains the app scaffold and tooling; implement each UI feature only after approval.

- Put browser UI and server routes under `src/app`; keep Factory workflow ownership in the backend.
- Future Factory API access goes through authenticated server routes. Keep backend credentials and
  connector secrets server-side; use `NEXT_PUBLIC_*` only for deliberately public configuration.
- Use shared Oxlint policy from `../tools/oxlint/base-config.ts`, plus this package's React,
  accessibility, and Next.js rules. Resolve lint errors without weakening the shared rules.
- Before writing or changing tests, read `../.agents/skills/test-audit/SKILL.md`. Prefer user-visible
  Playwright contracts with repeatable attachments for UI behavior. Add meaningful tests before the
  feature, then wire their suite into `check`; this scaffold has no feature tests.
- Read `README.md` when running the client or changing its production deployment.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
