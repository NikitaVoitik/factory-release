# Source map and adaptation boundaries

This is a factory-maintained synthesis, not an official upstream skill. It
paraphrases test-design methods; it does not vendor an agent definition, runtime,
script, or tool allowlist. References are pinned or versioned below.

| Skill component                                                    | Source                                                                      | What is reused or adapted                                                                                                                |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Scenario structure and independence                                | [Microsoft Playwright planner][planner]                                     | Starting assumptions, steps, outcomes, success/failure criteria, user types, explicit negative and edge cases, written plan              |
| Partitions, boundaries, decision tables, transitions               | [ISTQB CTFL v4.0.1][istqb], §§4.2.1–4.2.4                                   | Standard test-design techniques; feasible combinations and justified reductions rather than an exhaustive method quota                   |
| Privilege/request reasoning and server-side checks                 | [OWASP WSTG v4.2, WSTG-ATHZ-02][owasp]                                      | Different-privilege and identity checks at protected requests; GUI restrictions alone are insufficient                                   |
| Counterexample review                                              | [Superpowers `writing-good-tests`][counterexamples]                         | Name the incorrect behavior a test would catch; challenge self-confirming coverage                                                       |
| Compact steps, completion criteria, conditional reference          | Local `writing-for-agents` authoring guidance                               | General method stays in the skill; authorization detail is loaded on the branch that needs it                                            |
| Change-impact trace, oracle distinction, scenario-to-model mapping | Factory synthesis                                                           | Bridge task facts and changed boundaries to the standard techniques; do not treat implementation as the sole source of expected behavior |
| Persistent authority across entitlement changes                    | Factory application of state-transition testing and OWASP privilege testing | Exercise the same credential before/after a controlling-state change; not a claimed verbatim OWASP entitlement procedure                 |
| Availability, isolation, cleanup, evidence, result reconciliation  | Factory integration                                                         | Fit the plan to the invocation while retaining unavailable obligations; permissions and verdict/publication rules remain with the runner |

## Deliberately not imported

- Playwright's mandatory page setup, seed execution, named planner tools, browser
  tool allowlist, generator, and healer workflows. The factory may select HTTP,
  browser, or command methods without installing that runtime.
- Anthropic's [official `webapp-testing` skill][webapp]. It is useful execution
  guidance, but it is not the source of the coverage-design method.
- Superpowers' complete TDD workflow. Product implementation and the factory's
  existing test-audit policy retain their own ownership.
- A task-specific subscription checklist, a new acceptance engine, or a claim
  that a skill can guarantee semantic completeness.

The factory invocation owns delivery and loading of this skill. Creating these
files alone does not establish that a deployed agent read them; verify loading
from the saved invocation transcript.

[planner]: https://github.com/microsoft/playwright/blob/7ad3fba1aad9471c7e46d67a11b0e710a5d77ea8/packages/playwright/src/agents/playwright-test-planner.agent.md
[istqb]: https://istqb.org/wp-content/uploads/2024/11/ISTQB_CTFL_Syllabus_v4.0.1.pdf
[owasp]: https://owasp.org/www-project-web-security-testing-guide/v42/4-Web_Application_Security_Testing/05-Authorization_Testing/02-Testing_for_Bypassing_Authorization_Schema
[counterexamples]: https://github.com/obra/superpowers/blob/8ca22dba9a94f28898bbce59f2537ff4d87c747d/skills/test-driven-development/writing-good-tests.md
[webapp]: https://github.com/anthropics/skills/blob/8a1541c4a3ffa5a20a5a91de0dcf3f0bab1d1ef4/skills/webapp-testing/SKILL.md
