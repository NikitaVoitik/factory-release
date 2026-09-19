# QA foundation

## Purpose

The factory is the cross-repository acceptance layer for the company's Next.js client and NestJS API. It
does not replace product-level Vitest, Jest, Storybook, or Manager Mode evaluations. It provides the
small set of release-critical journeys that prove deployed components work together.

## Quality layers

1. **Product checks** — type checking, linting, unit tests, component tests, and service integration
   tests stay in `client` and `server`.
2. **Factory acceptance checks** — Playwright exercises deployed HTTP contracts and browser journeys.
   These checks are deterministic and suitable for required CI status checks.
3. **Agent exploration** — an agent explores changed and adjacent behavior, preserving screenshots,
   traces, requests, and a structured report. Agent findings are advisory until reproduced.
4. **Regression promotion** — a confirmed defect is encoded at the lowest stable layer that catches
   it. This is how the suite grows without turning every check into a slow browser test.

```mermaid
flowchart TD
    A["Client and server checks"] --> B["Deploy preview or staging"]
    B --> C["Deterministic factory acceptance"]
    C --> D["Agent exploratory QA"]
    D --> E["Evidence-backed finding"]
    E --> F["Human triage"]
    F --> G["Promote to regression test"]
    G --> A
```

## Test ownership

| Behavior                                                  | Owner                          |
| --------------------------------------------------------- | ------------------------------ |
| Pure function, component, controller, or service behavior | Product repository             |
| Client/API compatibility and critical browser journeys    | Factory                        |
| Visual component states                                   | Client Storybook and Chromatic |
| Generative quality and Manager tool behavior              | Client Manager evaluations     |
| Unscripted changed-area exploration                       | Factory agent layer            |

## Reliability rules

- A smoke test should finish in seconds and have no dependency on another test.
- Browser assertions use roles, accessible names, and observable outcomes.
- API assertions check status and the smallest stable response contract.
- CI retains traces, screenshots, video, HTML, and JSON only on the appropriate failure paths.
- Retries reveal flakes; they are not evidence that a test is healthy. A test that passes only on
  retry must be investigated.
- Authenticated/destructive journeys require disposable accounts or a documented cleanup strategy
  before they become merge gates.

## Next foundation increments

1. Add a disposable-account API and authenticated Playwright setup without storing credentials.
2. Add one golden journey: log in, create a board, add a text source, reload, verify persistence,
   then delete the board.
3. Run acceptance against per-PR client/server preview URLs.
4. Define the agent report schema and changed-area scenario selection.
5. Publish the deterministic and exploratory evidence as one PR check summary.
