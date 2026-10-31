---
name: qa-test-design
description: "Use before selecting product QA checks for a task or code change, or when deciding whether completed checks justify acceptance. Derive coverage from contracts, decision tables, boundaries, and state transitions."
---

# QA test design

Write a short coverage plan before testing. Browser, HTTP and command checks are options, not quotas; pick what the behaviour needs.

## 1. Find what must be true

Read the task's acceptance criteria, the repository instructions and the actual change, including its callers, guards and tests. Separate what the task asks for from what the code happens to do, and note disagreements or gaps as questions.

List the observable contracts the change affects, including other consumers of shared code. Treat interfaces with different credentials, permissions or protocols as separate. Base assertions on documented behaviour, not guessed ordering, labels or response fields.

## 2. Model the cases

Use the simplest technique that fits:

- **Partitions:** materially different valid and invalid inputs; pick one representative of each.
- **Decision tables:** for behaviour controlled by several conditions, list the feasible combinations.
- **Boundaries:** cover each threshold and its neighbours.
- **State transitions:** when an earlier action changes later behaviour, cover the events, guards and resulting states, including rejected transitions.

**Access, plans and credentials.** Resolve plan and role labels to the real entitlement. Cover both allowed and denied cases: one success does not prove the allow rule, and one denial does not prove the deny rule. Tell invalid credentials apart from valid ones with too little privilege. For object access, check other users' objects as well as other roles. When authority outlives issuance (API keys, sessions), use the same credential before and after the controlling state changes; a new ineligible account says nothing about a key issued earlier. UI hiding is not server authorization.

## 3. Write scenarios

For each scenario give: a short ID, what it covers, the starting state, the steps, the expected result and its source, and what evidence tells pass from fail. Scenarios are independent but may have several steps. Check the resulting state itself; a successful setup call does not prove it.

If a scenario looks impossible, plan how to force the state (see the playbook). It stays in the plan until you have tried it; never swap it for an easier interface.

## 4. Challenge the plan

Name wrong implementations that could still pass: an allow rule that is too broad, a missing allowed case, an off-by-one boundary, a check made only at setup, stale state after a transition. Make sure a scenario catches each, or note the gap. Remove only true duplicates.

## 5. Reconcile

After testing, sort each obligation into verified, failed, blocked, or excluded with a reason. An attempt, a setup step or a missing result is not verification. Decide the outcome from that sort as the playbook's **Outcome** describes: an unverified obligation that is the task's main change keeps the run from passing.

## Plan format

A compact Markdown file with: sources and questions, the case model, the scenarios, and the challenge with known gaps. A planning-only invocation stops there. Attribution is in the [source map](references/sources.md).
