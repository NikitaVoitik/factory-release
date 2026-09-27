# Structured attempt adapters

These adapters connect the existing structured QA and software task contracts to the shared
Codex runtime. They own task-specific prompts, workspace preparation, and result validation;
the QA worker owns evidence finalization, and the software publisher owns PR publication.

Named conversational agents using supported workspace and completion modes do not need a new
adapter class. Their local one-shot path remains in `../named-agent-run.ts`.
