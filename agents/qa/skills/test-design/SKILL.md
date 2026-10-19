---
name: qa-test-design
description: "Use before selecting product QA checks for a task or code change, or when deciding whether completed checks justify acceptance. Derive coverage from contracts, decision tables, boundaries, and state transitions."
---

# QA test design

Produce a reviewable coverage plan before execution. Select methods from the behavior and available capabilities; browser, HTTP, and command checks are options, not quotas. The invocation owns permissions, environments, credentials, isolation, evidence, and the final response protocol.

## 1. Establish the oracle and impact

Read the task's acceptance criteria, relevant repository instructions, and the actual change with its callers, guards, and existing tests. Separate the intended contract from what the implementation currently does. Record disagreements or missing requirements as questions with their consequences for verification.

Use documented contracts rather than guessed ordering or exact marketing names for discovery and assertions. Require order or exact labels only when the contract specifies them. Masked schemas are not evidence that values are missing; verify presence or behavior through supported observations.

Correct or replace known-false assertions with a supported oracle before execution. A guessed `profile.email` response contract or deliberately false assertion is not an impossible feature test or an untestable limitation. An actual product failure against a supported oracle remains failed.

Identify affected observable contracts and enforcement boundaries, including shared consumers outside the apparent entry point. Distinguish interfaces that use different credentials, permissions, or protocols.

**Done when:** each task obligation and relevant changed boundary has a source, an expected behavior or explicit question, and a place in the coverage model.

## 2. Model the cases

Use the simplest applicable test-design technique:

- **Equivalence partitions:** identify materially different valid and invalid classes; select representatives and explain any classes treated as equivalent.
- **Decision tables:** for behavior controlled by multiple conditions, list feasible condition/action rows. Merge rows only when the irrelevant conditions and shared outcome are justified.
- **Boundary values:** identify thresholds and inclusive/exclusive comparisons; cover the boundary and the neighboring behavior that could expose a mistake.
- **State transitions:** where an earlier action changes later behavior, model events, guards, and resulting states. Include relevant rejected transitions.

For access control, entitlements, roles, or persistent credentials, read [authorization test design](references/authorization.md) before reducing cases. Resolve user-visible labels to actual contracts rather than assuming either equivalence or difference from their names.

**Done when:** relevant conditions, partitions, boundaries, and transitions are represented or explicitly excluded with a reason. Unknowns remain visible.

## 3. Turn the model into scenarios

Give each selected scenario:

| Field | Required content |
| --- | --- |
| Check ID | Stable, unique identifier used throughout execution and reporting |
| Coverage | Obligation and model row, partition, boundary, or transition |
| Starting state | Identity, data and verified prerequisites |
| Action | Observable steps using an available verification method |
| Oracle | Expected result and its requirement/specification source |
| Proof | Assertions and evidence that distinguish success from failure |
| Availability | Executable, provisionally unavailable with a named capability, or pending a question |

Scenarios are independent of one another, but may contain multiple ordered steps to verify a transition. Check the resulting state at its synchronization boundary rather than assuming that a successful setup action established it.

During planning, assess feasibility against the supplied target-execution capabilities and their exact restrictions. Planning-only permissions prevent performing a scenario now, not proposing an authorized later scenario. Match the required state, setup flow, authentication, and assertions to those capabilities before marking a dependency missing; absence of a fixture does not rule out a supported product setup flow.

A scenario marked unavailable during planning is provisional. Hard-to-reach states, such as a brief pending state, a failure path or a documented timeout, are usually reachable by forcing them; plan how. Execution must attempt every provisionally unavailable scenario under the playbook's **Before blocking a check** rules before completing it as blocked.

Setup evidence substantiates setup; evidence at the affected enforcement boundary substantiates that contract. Keep an unavailable obligation in the plan rather than substituting an easier interface. Mark risk-based reductions explicitly.

**Done when:** each modeled obligation maps to an executable scenario with a meaningful assertion and feasible setup and evidence path, or to a visible gap naming the missing capability or policy question and its coverage consequence.

## 4. Challenge coverage before executing

Name plausible incorrect implementations that could still pass the plan: an overbroad allow rule, a missing allowed case, an off-by-one boundary, a check made only during setup, or a stale state after a transition. For each relevant counterexample, identify the scenario that rejects it or improve the model.

Prune duplicate scenarios only after retaining the distinct regression they protect. Test count and method count are not coverage measures.

**Done when:** the plan explains both the credible mistakes it detects and the material mistakes it cannot currently rule out.

Execute the selected scenarios using the playbook's **Check execution and evidence** lifecycle before reconciling results.

## 5. Reconcile results with the plan

After execution, distinguish **verified**, **contradicted**, **blocked**, **unknown**, and **excluded with justification** obligations. An attempted action, successful setup, or missing evidence is not a verified contract. Reconcile new discoveries with the model before recommending acceptance.

Produce a coverage conclusion supported by the executed scenarios and unresolved obligations. For a genuine untestable limitation, document the unverified contract, constraint/proof and supported alternatives tried; keep its completed check blocked. Apply the playbook's completed-limitations policy to the overall verdict, including the explicit "passed with limitations" summary when eligible. Temporary execution failures, unfinished checks, invalid journals, missing required executed evidence and product failures are not waivable. Use the invocation's evidence, verdict, and publication contracts; this skill neither replaces them nor grants additional capabilities.

## Planning output

Use a compact Markdown plan containing:

1. Sources, intended behavior, affected contracts, and questions.
2. The selected coverage model and justified reductions.
3. Scenarios with the fields above.
4. Counterexample review and coverage gaps.

For a planning-only invocation, stop there. It produces neither execution evidence nor a QA verdict. For attribution and adaptation boundaries, see the [source map](references/sources.md).
