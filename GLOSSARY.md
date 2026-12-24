# Ralph Loop

A Pi extension that repeats a prompt from a clean session checkpoint. This context covers the loop lifecycle driven by the `/loop` command and ordinary user messages.

## Language

**Loop**:
A bounded sequence of one or more **Iterations** over the same **Loop Prompt**, starting from a **Loop Checkpoint**.
_Avoid_: Ralph loop, retry cycle, loop run

**Armed Loop**:
A **Loop** whose **Iteration Count** has been set but that has not started; it waits for the next **Triggering Message**.
_Avoid_: pending loop, queued loop, staged loop

**Active Loop**:
A **Loop** that is currently running its **Iterations**.
_Avoid_: running loop

**Triggering Message**:
The idle human message that starts an **Armed Loop**. It is the first **Iteration** and supplies the **Loop Prompt** and any attached images.
_Avoid_: kickoff prompt, first prompt

**Loop Prompt**:
The user input repeated for every **Iteration** of a **Loop**.
_Avoid_: prompt, task

**Iteration Count**:
The total number of **Iterations** a **Loop** will run, including the **Triggering Message**.
_Avoid_: max iterations, iteration cap, limit

**Iteration**:
One agent run of the **Loop Prompt**. The first **Iteration** is the **Triggering Message**; each later **Iteration** starts from the **Loop Checkpoint** and re-sends the **Loop Prompt**.
_Avoid_: run, attempt, cycle, pass

**Loop Checkpoint**:
The session-tree position just before the **Triggering Message** enters context, used to reset active context between **Iterations**.
_Avoid_: checkpoint, reset point
