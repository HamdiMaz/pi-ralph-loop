# Ralph Loop

Ralph Loop is a [Pi](https://pi.dev) extension that repeats a prompt from a clean session checkpoint. It is useful when you want several independent attempts at the same task without carrying forward each previous attempt's active branch context.

## Features

- Adds `/loop <iterations>` to arm a bounded loop. Arming does not start the agent or send anything.
- The next idle user message starts the loop as iteration 1 and becomes the loop prompt.
- Creates a hidden session checkpoint just before that first message enters context.
- After each agent run, navigates back to the checkpoint with `summarize: false`, clears the editor, and re-sends the loop prompt.
- Repeats attached images and re-expands skill/prompt-template input on every iteration.
- Calling `/loop` with no arguments cancels an armed loop, or requests a graceful stop after the current run when a loop is active.
- Refuses to arm while the agent is busy or messages are queued.
- Refuses `/loop <iterations>` while a loop is active; Escape still aborts the agent and stops the loop immediately.
- Stops automatically on session shutdown.

## Install

After publication:

```bash
pi install npm:pi-ralph-loop
```

For local development from this checkout:

```bash
pi -e ./extensions/index.ts
```

Or create `.pi/settings.json` in this checkout for project-local loading:

```json
{
  "packages": [".."]
}
```

## Usage

Arm a loop with the total iteration count, then send the message to repeat:

```text
/loop 5
Improve the current implementation and run tests
```

`/loop 5` only arms the loop and shows `Loop armed: 5` in the status bar. Sending the message starts iteration 1 (`Loop 1/5`); Ralph Loop then resets to the checkpoint and re-sends that same message until all 5 iterations have run. `/loop 1` runs the message once with no reset.

To cancel an armed loop before sending a message, run `/loop`. To stop an active loop, run `/loop` again or press Escape. A graceful stop finishes the current agent run before stopping; Escape aborts it immediately.

## Safety notes

Pi extensions run with your local Pi permissions. Ralph Loop can automatically send the same prompt multiple times, so install it only in projects where repeated agent runs are expected and review the prompt before starting a loop.

## Behavior notes

- The iteration count is the total number of runs, including the message that starts the loop. Any positive safe integer is accepted; `/loop 1` is a single run.
- Armed state lives only in the current Pi session's memory and is consumed one-shot by the starting message. It does not survive restart or resume.
- The extension only starts on the next idle human input (typed or RPC). Extension-injected messages and input received while the agent is busy do not consume the arm.
- Each loop stores a `ralph-loop-checkpoint` custom session entry. Custom entries do not participate in LLM context, but they give the extension an exact tree navigation target.
- Ralph Loop uses Pi session tree navigation, so previous attempts remain available in session history even though the active context is reset between iterations.
- A model or API error counts as an iteration and the loop continues until the iteration count is reached. Checkpoint, reset, idle-wait, and prompt-send failures stop the loop and report the error.
- If checkpoint creation, scheduling, idle waiting, prompt sending, or context reset fails, Ralph Loop clears its status and reports the failure instead of leaving a stale active loop.

## Development

```bash
npm run verify
```

`npm run verify` runs the test, lint, and typecheck suites. The package also runs this verification automatically before `npm pack`/publish via `prepack`.
