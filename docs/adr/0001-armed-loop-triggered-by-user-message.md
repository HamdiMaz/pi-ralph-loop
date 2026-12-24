# Arm loops with `/loop <N>` and start them from the next user message

`/loop` originally took the prompt and started the first iteration immediately, while `/loop-settings` stored the iteration limit in session entries. That coupled the count to the prompt and made the command start agent work before the user was ready. We now make `/loop <N>` arm an in-memory, one-shot **Armed Loop** with no agent response; the next idle human message becomes the first **Iteration** and supplies the **Loop Prompt**. `/loop-settings` and the persisted limit are removed, and the **Loop Checkpoint** is created just before that triggering message enters context.

## Considered Options

- Keep `/loop <prompt>` as a legacy immediate-start form and `/loop-settings` as a persisted default: rejected because `/loop 5` would be ambiguous between a count and a prompt, and two sources of the **Iteration Count** would drift.
- Create the **Loop Checkpoint** when `/loop <N>` runs: rejected because the checkpoint would precede whatever the user might do before sending the message; placing it just before the **Triggering Message** preserves the old "reset discards the whole attempt" semantics.

## Consequences

- This is a breaking change to the `/loop` command contract and removes `/loop-settings` and `ralph-loop-settings` session entries.
- Arming is per-session memory only, so it does not survive restart or resume.
