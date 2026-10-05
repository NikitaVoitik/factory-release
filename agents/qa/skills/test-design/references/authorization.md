# Authorization test design

Use this reference when access depends on identity, roles, entitlement, or a credential issued earlier. Derive the concrete cases from the product contract and change; this is not a permanent list of plan names or a Cartesian quota.

## Conditions and enforcement surfaces

Identify relevant independent conditions, such as:

- Identity and tenant/resource ownership.
- Credential validity, authentication scheme, and supported protocol.
- Current privilege or entitlement category and lifecycle state.
- Requested operation and resource.
- Exceptions, historical eligibility, thresholds, or grace/propagation rules.

Trace the contract at each affected boundary: issuing authority, exercising it, and renewing or revoking it can have different checks. UI availability is not an oracle for server authorization. A login credential and a public API credential are different surfaces unless their equivalence is established.

Resolve labels to the underlying entitlement and verify the mapping where needed. Treat expected outcomes inferred only from implementation as hypotheses when the requirement is ambiguous. Ask about conflicts instead of making the current code the unquestionable oracle.

## Decision table and representative cases

Build feasible condition/action rows before choosing accounts or setup flows. Include relevant allowed and denied classes; a single valid example does not establish the allow rule, and a single denial does not establish the deny rule. Distinguish invalid credentials from valid credentials with insufficient privilege.

Justify equivalence reductions and infeasible combinations. Risk-based omissions remain declared gaps, not evidence that the remaining cases generalize. When an exception depends on a threshold, model its exact boundary and neighboring cases.

For object-scoped authorization, consider both vertical privilege differences and horizontal access between isolated identities or tenants. Apply only relevant dimensions; the task and changed boundaries determine them.

## Credential lifecycle and transitions

When authority persists beyond issuance, test relevant sequences with the same credential or session: establish eligibility, obtain authority, change the controlling state, and exercise the protected operation again.

Define expected behavior and the transition-completion oracle before choosing a setup mechanism. Account for documented grace, caching, expiration, and propagation semantics. A new ineligible account does not establish what happens to previously issued authority.

Use only capabilities authorized by the invocation. An unavailable billing portal immediate entitlement change may be a genuine external-transition limitation after documenting its constraint/proof and supported alternatives tried. Keep the transition check blocked and name what remains unverified; reconcile the overall verdict under the playbook's completed-limitations policy. A simulated entitlement change cannot establish an external billing or webhook contract. A lower-priced monthly plan does not prove non-Pro; verify the actual entitlement and transition-completion oracle.

## Counterexample review

Would the selected cases reject a broader allow rule, an omitted eligible class, confusion between lifecycle states, authorization enforced only at issuance, or authorization enforced on only one affected interface?

Map each relevant counterexample to a scenario or a visible gap. The [source map](sources.md) distinguishes the standards behind this method from the integration choices.
