import test from "node:test";
import assert from "node:assert/strict";

import {
	RalphLoopController,
	parseIterationCount,
	type LoopSessionContextLike,
} from "../extensions/loop-controller.ts";

type TestEntry = {
	type: string;
	id: string;
	parentId: string | null;
	customType?: string;
	data?: unknown;
	message?: {
		role: string;
		content: Array<{ type: string; text: string }>;
	};
};

function userEntry(id: string, parentId: string | null, text = "root prompt"): TestEntry {
	return {
		type: "message",
		id,
		parentId,
		message: {
			role: "user",
			content: [{ type: "text", text }],
		},
	};
}

function rootUserEntry(id: string, text = "root prompt"): TestEntry {
	return userEntry(id, null, text);
}

function assistantEntry(id: string, parentId: string): TestEntry {
	return {
		type: "message",
		id,
		parentId,
		message: {
			role: "assistant",
			content: [{ type: "text", text: "done" }],
		},
	};
}

function checkpointEntry(
	id: string,
	parentId: string | null,
	prompt: string,
	iterationCount: number,
): TestEntry {
	return {
		type: "custom",
		customType: "ralph-loop-checkpoint",
		data: { prompt, iterationCount },
		id,
		parentId,
	};
}

function createContext(entries: TestEntry[] = [rootUserEntry("root")], initialLeafId?: string | null) {
	let idle = true;
	let pendingMessages = false;
	let leafId = initialLeafId ?? entries.at(-1)?.id ?? null;
	const actions: string[] = [];
	const ctx = {
		actions,
		setIdle(value: boolean) {
			idle = value;
		},
		setPendingMessages(value: boolean) {
			pendingMessages = value;
		},
		isIdle() {
			return idle;
		},
		hasPendingMessages() {
			return pendingMessages;
		},
		abort() {
			actions.push("abort");
		},
		async waitForIdle() {
			actions.push("waitForIdle");
		},
		sessionManager: {
			getLeafId() {
				return leafId;
			},
			getEntries() {
				return entries;
			},
		},
		async navigateTree(targetId: string, options: { summarize?: boolean }) {
			actions.push(`navigate:${targetId}:summarize=${String(options.summarize)}`);
			leafId = targetId;
			return { cancelled: false };
		},
		ui: {
			theme: {
				fg(color: string, text: string) {
					return `${color}:${text}`;
				},
			},
			notify(message: string, type = "info") {
				actions.push(`notify:${type}:${message}`);
			},
			setStatus(key: string, text: string | undefined) {
				actions.push(`status:${key}:${text ?? ""}`);
			},
			setEditorText(text: string) {
				actions.push(`editor:${text}`);
			},
		},
	};
	return ctx;
}

type SentMessage = { prompt: string; images?: readonly unknown[] };

function createHarness(
	options: {
		createResetCheckpoint?: (
			ctx: LoopSessionContextLike,
			prompt: string,
			iterationCount: number,
		) => string | undefined;
		sendUserMessage?: (prompt: string, images: readonly unknown[] | undefined) => Promise<void> | void;
		schedule?: (task: () => Promise<void> | void) => void;
	} = {},
) {
	const sentPrompts: string[] = [];
	const sentMessages: SentMessage[] = [];
	const scheduled: Array<() => Promise<void> | void> = [];
	const controller = new RalphLoopController({
		createResetCheckpoint: options.createResetCheckpoint,
		sendUserMessage(prompt, images) {
			sentPrompts.push(prompt);
			sentMessages.push({ prompt, images });
			if (options.sendUserMessage) {
				return options.sendUserMessage(prompt, images);
			}
		},
		schedule(task) {
			if (options.schedule) {
				options.schedule(task);
				return;
			}
			scheduled.push(task);
		},
	});
	return { controller, sentPrompts, sentMessages, scheduled };
}

async function runNextScheduled(scheduled: Array<() => Promise<void> | void>) {
	const task = scheduled.shift();
	assert.ok(task, "expected a scheduled continuation");
	await task();
}

async function armAndTrigger(
	controller: RalphLoopController,
	ctx: ReturnType<typeof createContext>,
	iterationCount: number,
	prompt: string,
	images?: readonly unknown[],
) {
	await controller.handleCommand(String(iterationCount), ctx);
	controller.handleInput({ text: prompt, images, source: "interactive" }, ctx);
	return controller.handleBeforeAgentStart(
		{ type: "before_agent_start", messageType: "user", prompt },
		ctx,
	);
}

test("parseIterationCount accepts positive safe integers and rejects invalid values", () => {
	assert.equal(parseIterationCount("1"), 1);
	assert.equal(parseIterationCount(" 25 "), 25);
	assert.equal(parseIterationCount("0"), undefined);
	assert.equal(parseIterationCount("-3"), undefined);
	assert.equal(parseIterationCount("1.5"), undefined);
	assert.equal(parseIterationCount("abc"), undefined);
	assert.equal(parseIterationCount("9007199254740992"), undefined);
});

test("/loop <N> arms a loop without sending a prompt or starting an agent run", async () => {
	const { controller, sentPrompts, scheduled } = createHarness();
	const ctx = createContext();

	await controller.handleCommand("5", ctx);

	assert.deepEqual(sentPrompts, []);
	assert.deepEqual(scheduled, []);
	assert.deepEqual(controller.getState(), {
		armed: true,
		active: false,
		prompt: "",
		iterationsStarted: 0,
		iterationCount: 5,
		stopRequested: false,
	});
	assert.ok(ctx.actions.includes("status:ralph-loop:warning:Loop armed: 5"));
	assert.ok(ctx.actions.includes("notify:info:Ralph Loop armed for 5 iterations. Send a message to start."));
});

test("/loop rejects invalid iteration counts without arming", async () => {
	for (const input of ["0", "-1", "abc", "1.5", "9007199254740992"]) {
		const { controller } = createHarness();
		const ctx = createContext();

		await controller.handleCommand(input, ctx);

		assert.equal(controller.getState().armed, false, `expected ${input} to be rejected`);
		assert.ok(ctx.actions.includes("notify:warning:Usage: /loop <iterations> (positive integer)"));
	}
});

test("/loop without arguments shows usage when idle and unarmed", async () => {
	const { controller, sentPrompts } = createHarness();
	const ctx = createContext();

	await controller.handleCommand("   ", ctx);

	assert.deepEqual(sentPrompts, []);
	assert.equal(controller.getState().armed, false);
	assert.ok(ctx.actions.includes("notify:warning:Usage: /loop <iterations>"));
});

test("/loop without arguments disarms an armed loop while idle", async () => {
	const { controller } = createHarness();
	const ctx = createContext();

	await controller.handleCommand("4", ctx);
	ctx.actions.length = 0;
	await controller.handleCommand("", ctx);

	assert.equal(controller.getState().armed, false);
	assert.ok(ctx.actions.includes("status:ralph-loop:"));
	assert.ok(ctx.actions.includes("notify:info:Ralph Loop disarmed."));
	ctx.actions.length = 0;
	assert.equal(controller.handleBeforeAgentStart({ type: "before_agent_start", messageType: "user" }, ctx), false);
	assert.ok(!ctx.actions.some((action) => action.startsWith("status:")));
});

test("a second /loop <N> overwrites the armed iteration count", async () => {
	const { controller } = createHarness();
	const ctx = createContext();

	await controller.handleCommand("5", ctx);
	await controller.handleCommand("2", ctx);

	assert.equal(controller.getState().armed, true);
	assert.equal(controller.getState().iterationCount, 2);
	assert.ok(ctx.actions.includes("status:ralph-loop:warning:Loop armed: 2"));
});

test("/loop refuses to arm while the agent is busy", async () => {
	const { controller } = createHarness();
	const ctx = createContext();
	ctx.setIdle(false);

	await controller.handleCommand("3", ctx);

	assert.equal(controller.getState().armed, false);
	assert.ok(ctx.actions.includes("notify:warning:Ralph Loop can only be armed while the agent is idle."));
});

test("/loop refuses to arm while another message is queued", async () => {
	const { controller } = createHarness();
	const ctx = createContext();
	ctx.setPendingMessages(true);

	await controller.handleCommand("3", ctx);

	assert.equal(controller.getState().armed, false);
	assert.ok(ctx.actions.includes("notify:warning:Ralph Loop can only be armed when no messages are queued."));
});

test("/loop <N> while active is refused and does not re-arm", async () => {
	const { controller } = createHarness();
	const ctx = createContext();

	await armAndTrigger(controller, ctx, 3, "keep going");
	ctx.actions.length = 0;
	await controller.handleCommand("2", ctx);

	assert.equal(controller.getState().active, true);
	assert.equal(controller.getState().iterationCount, 3);
	assert.equal(controller.getState().stopRequested, false);
	assert.ok(ctx.actions.includes("notify:warning:Ralph Loop is already active. Run /loop to stop it."));
});

test("calling /loop while active requests a graceful stop and does not queue another prompt", async () => {
	const { controller, sentPrompts, scheduled } = createHarness();
	const ctx = createContext([rootUserEntry("root"), assistantEntry("assistant", "root")], "root");

	await armAndTrigger(controller, ctx, 3, "keep going");
	ctx.setIdle(false);
	await controller.handleCommand("", ctx);

	assert.equal(controller.getState().stopRequested, true);
	assert.deepEqual(sentPrompts, []);
	assert.ok(ctx.actions.includes("notify:info:Ralph Loop will stop after the current run finishes."));

	ctx.setIdle(true);
	controller.handleAgentEnd();
	await runNextScheduled(scheduled);

	assert.equal(controller.getState().active, false);
	assert.deepEqual(sentPrompts, []);
	assert.ok(ctx.actions.includes("status:ralph-loop:"));
});

test("calling /loop while active and already idle stops immediately with a single notification", async () => {
	const { controller, sentPrompts } = createHarness();
	const ctx = createContext();

	await armAndTrigger(controller, ctx, 3, "keep going");
	ctx.actions.length = 0;
	await controller.handleCommand("", ctx);

	assert.equal(controller.getState().active, false);
	assert.deepEqual(sentPrompts, []);
	assert.deepEqual(
		ctx.actions.filter((action) => action.startsWith("notify:")),
		["notify:info:Ralph Loop stopped."],
	);
	assert.ok(ctx.actions.includes("status:ralph-loop:"));
});

test("interrupt stops the active loop and aborts the current agent run", async () => {
	const { controller, sentPrompts } = createHarness();
	const ctx = createContext();

	await armAndTrigger(controller, ctx, 3, "stop on escape");
	ctx.actions.length = 0;

	assert.equal(controller.interrupt(ctx), true);
	controller.handleAgentEnd();

	assert.deepEqual(sentPrompts, []);
	assert.equal(controller.getState().active, false);
	assert.ok(ctx.actions.includes("abort"));
	assert.ok(ctx.actions.includes("status:ralph-loop:"));
	assert.ok(ctx.actions.includes("notify:info:Ralph Loop stopped."));
});

test("interrupt ignores an armed loop that has not started", async () => {
	const { controller } = createHarness();
	const ctx = createContext();

	await controller.handleCommand("3", ctx);

	assert.equal(controller.interrupt(ctx), false);
	assert.equal(controller.getState().armed, true);
});

test("input from an extension does not trigger or consume an armed loop", async () => {
	const { controller } = createHarness();
	const ctx = createContext();

	await controller.handleCommand("3", ctx);
	controller.handleInput({ text: "injected", source: "extension" }, ctx);

	assert.equal(
		controller.handleBeforeAgentStart({ type: "before_agent_start", messageType: "user" }, ctx),
		false,
	);
	assert.equal(controller.getState().armed, true);
});

test("non-idle input does not consume an armed loop", async () => {
	const { controller } = createHarness();
	const ctx = createContext();

	await controller.handleCommand("3", ctx);
	ctx.setIdle(false);
	controller.handleInput({ text: "queued while busy", source: "interactive" }, ctx);
	ctx.setIdle(true);

	assert.equal(
		controller.handleBeforeAgentStart({ type: "before_agent_start", messageType: "user" }, ctx),
		false,
	);
	assert.equal(controller.getState().armed, true);

	controller.handleInput({ text: "now idle", source: "interactive" }, ctx);
	assert.equal(
		controller.handleBeforeAgentStart({ type: "before_agent_start", messageType: "user" }, ctx),
		true,
	);
	assert.equal(controller.getState().active, true);
});

test("an idle human message starts the armed loop as the first iteration without resending it", async () => {
	const entries = [rootUserEntry("root")];
	let leafId: string | null = "root";
	const checkpointCalls: Array<{ prompt: string; iterationCount: number }> = [];
	const { controller, sentPrompts } = createHarness({
		createResetCheckpoint(_ctx, prompt, iterationCount) {
			checkpointCalls.push({ prompt, iterationCount });
			entries.push(checkpointEntry("checkpoint", leafId, prompt, iterationCount));
			leafId = "checkpoint";
			return "checkpoint";
		},
	});
	const ctx = createContext(entries, leafId);

	await controller.handleCommand("3", ctx);
	controller.handleInput({ text: "ship it", source: "interactive" }, ctx);
	const started = controller.handleBeforeAgentStart(
		{ type: "before_agent_start", messageType: "user", prompt: "ship it" },
		ctx,
	);

	assert.equal(started, true);
	assert.deepEqual(checkpointCalls, [{ prompt: "ship it", iterationCount: 3 }]);
	assert.deepEqual(sentPrompts, []);
	assert.deepEqual(controller.getState(), {
		armed: false,
		active: true,
		prompt: "ship it",
		iterationsStarted: 1,
		iterationCount: 3,
		stopRequested: false,
	});
	assert.ok(ctx.actions.includes("status:ralph-loop:warning:Loop 1/3"));
});

test("before_agent_start does nothing without a pending trigger", () => {
	const { controller } = createHarness();
	const ctx = createContext();

	assert.equal(
		controller.handleBeforeAgentStart({ type: "before_agent_start", messageType: "user" }, ctx),
		false,
	);
	assert.equal(controller.getState().armed, false);
	assert.equal(controller.getState().active, false);
});

test("a non-user before_agent_start clears any pending trigger and leaves the loop armed", async () => {
	const { controller } = createHarness();
	const ctx = createContext();

	await controller.handleCommand("3", ctx);
	controller.handleInput({ text: "pending", source: "interactive" }, ctx);

	assert.equal(
		controller.handleBeforeAgentStart({ type: "before_agent_start", messageType: "custom" }, ctx),
		false,
	);
	assert.equal(controller.getState().armed, true);

	controller.handleInput({ text: "real message", source: "interactive" }, ctx);
	assert.equal(
		controller.handleBeforeAgentStart({ type: "before_agent_start", messageType: "user" }, ctx),
		true,
	);
	assert.equal(controller.getState().prompt, "real message");
});

test("loop startup reports reset checkpoint failures without activating the loop", async () => {
	const { controller } = createHarness({
		createResetCheckpoint() {
			throw new Error("session is read-only");
		},
	});
	const ctx = createContext();

	await controller.handleCommand("3", ctx);
	controller.handleInput({ text: "cannot checkpoint", source: "interactive" }, ctx);
	const started = controller.handleBeforeAgentStart(
		{ type: "before_agent_start", messageType: "user" },
		ctx,
	);

	assert.equal(started, false);
	assert.equal(controller.getState().armed, false);
	assert.equal(controller.getState().active, false);
	assert.ok(ctx.actions.includes("status:ralph-loop:"));
	assert.ok(
		ctx.actions.includes(
			"notify:error:Ralph Loop could not start: reset checkpoint failed: session is read-only",
		),
	);
});

test("loop startup reports reset checkpoint failures even when the thrown value cannot be stringified", async () => {
	const thrownValue = {
		toString() {
			throw new Error("toString failed");
		},
	};
	const { controller } = createHarness({
		createResetCheckpoint() {
			throw thrownValue;
		},
	});
	const ctx = createContext();

	await controller.handleCommand("3", ctx);
	controller.handleInput({ text: "cannot checkpoint", source: "interactive" }, ctx);

	assert.doesNotThrow(() =>
		controller.handleBeforeAgentStart({ type: "before_agent_start", messageType: "user" }, ctx),
	);
	assert.ok(
		ctx.actions.includes(
			"notify:error:Ralph Loop could not start: reset checkpoint failed: Unknown error",
		),
	);
});

test("agent_end resets active context with tree navigation before sending the next iteration", async () => {
	const entries = [rootUserEntry("root")];
	let leafId: string | null = "root";
	const { controller, sentPrompts, sentMessages, scheduled } = createHarness({
		createResetCheckpoint(_ctx, prompt, iterationCount) {
			entries.push(checkpointEntry("checkpoint", leafId, prompt, iterationCount));
			leafId = "checkpoint";
			return "checkpoint";
		},
	});
	const ctx = createContext(entries, leafId);
	const images = [{ type: "image", data: "abc", mimeType: "image/png" }];

	await armAndTrigger(controller, ctx, 2, "repeat me", images);
	ctx.actions.length = 0;
	controller.handleAgentEnd();
	await runNextScheduled(scheduled);

	assert.deepEqual(sentPrompts, ["repeat me"]);
	assert.deepEqual(sentMessages, [{ prompt: "repeat me", images }]);
	assert.deepEqual(
		ctx.actions.filter((action) => action.startsWith("navigate:") || action.startsWith("editor:")),
		["navigate:checkpoint:summarize=false", "editor:"],
	);
	assert.equal(controller.getState().iterationsStarted, 2);
	assert.ok(ctx.actions.includes("status:ralph-loop:warning:Loop 2/2"));
});

test("/loop 1 runs a single iteration and finishes when the agent is done", async () => {
	const { controller, sentPrompts, scheduled } = createHarness();
	const ctx = createContext();

	await armAndTrigger(controller, ctx, 1, "one shot");
	ctx.actions.length = 0;
	controller.handleAgentEnd();
	await runNextScheduled(scheduled);

	assert.deepEqual(sentPrompts, []);
	assert.equal(controller.getState().active, false);
	assert.ok(ctx.actions.includes("notify:info:Ralph Loop finished 1 iteration."));
	assert.ok(ctx.actions.includes("status:ralph-loop:"));
	assert.ok(!ctx.actions.includes("waitForIdle"));
});

test("the iteration count stops the loop after the configured number of total runs", async () => {
	const { controller, sentPrompts, scheduled } = createHarness();
	const ctx = createContext();

	await armAndTrigger(controller, ctx, 2, "bounded");
	controller.handleAgentEnd();
	await runNextScheduled(scheduled);
	controller.handleAgentEnd();
	await runNextScheduled(scheduled);

	assert.deepEqual(sentPrompts, ["bounded"]);
	assert.equal(controller.getState().active, false);
	assert.ok(ctx.actions.includes("notify:info:Ralph Loop finished 2 iterations."));
});

test("agent_end stops before resetting when another message is queued", async () => {
	const { controller, sentPrompts, scheduled } = createHarness();
	const ctx = createContext();

	await armAndTrigger(controller, ctx, 3, "do not interrupt queued work");
	ctx.setPendingMessages(true);
	controller.handleAgentEnd();
	await runNextScheduled(scheduled);

	assert.deepEqual(sentPrompts, []);
	assert.equal(controller.getState().active, false);
	assert.ok(ctx.actions.includes("notify:warning:Ralph Loop stopped: another message is queued."));
	assert.ok(!ctx.actions.includes("waitForIdle"), "queued work should stop the loop before waiting for idle");
	assert.deepEqual(
		ctx.actions.filter((action) => action.startsWith("navigate:") || action.startsWith("editor:")),
		[],
	);
});

test("agent_end stops after resetting if another message is queued before the next iteration", async () => {
	const { controller, sentPrompts, scheduled } = createHarness();
	const ctx = createContext();
	ctx.navigateTree = async (targetId: string, options: { summarize?: boolean }) => {
		ctx.actions.push(`navigate:${targetId}:summarize=${String(options.summarize)}`);
		ctx.setPendingMessages(true);
		return { cancelled: false };
	};

	await armAndTrigger(controller, ctx, 3, "do not race after reset");
	controller.handleAgentEnd();
	await runNextScheduled(scheduled);

	assert.deepEqual(sentPrompts, []);
	assert.equal(controller.getState().active, false);
	assert.ok(ctx.actions.includes("notify:warning:Ralph Loop stopped: another message is queued."));
	assert.deepEqual(
		ctx.actions.filter((action) => action.startsWith("navigate:") || action.startsWith("editor:")),
		["navigate:root:summarize=false", "editor:"],
	);
});

test("agent_end honors a stop request made during reset before starting the next iteration", async () => {
	const { controller, sentPrompts, scheduled } = createHarness();
	const ctx = createContext();
	ctx.navigateTree = async (targetId: string, options: { summarize?: boolean }) => {
		ctx.actions.push(`navigate:${targetId}:summarize=${String(options.summarize)}`);
		ctx.setIdle(false);
		await controller.handleCommand("", ctx);
		return { cancelled: false };
	};

	await armAndTrigger(controller, ctx, 3, "stop during reset");
	controller.handleAgentEnd();
	await runNextScheduled(scheduled);

	assert.deepEqual(sentPrompts, []);
	assert.equal(controller.getState().active, false);
	assert.ok(ctx.actions.includes("notify:info:Ralph Loop stopped."));
});

test("a custom reset checkpoint lets an empty session reset before the first loop prompt", async () => {
	const entries: TestEntry[] = [];
	const { controller, sentPrompts, scheduled } = createHarness({
		createResetCheckpoint(_ctx, prompt, iterationCount) {
			entries.push(checkpointEntry("checkpoint", null, prompt, iterationCount));
			return "checkpoint";
		},
	});
	const ctx = createContext(entries, null);

	await armAndTrigger(controller, ctx, 2, "fresh start");
	controller.handleAgentEnd();
	await runNextScheduled(scheduled);

	assert.deepEqual(sentPrompts, ["fresh start"]);
	assert.deepEqual(
		ctx.actions.filter((action) => action.startsWith("navigate:") || action.startsWith("editor:")),
		["navigate:checkpoint:summarize=false", "editor:"],
	);
	assert.equal(controller.getState().iterationsStarted, 2);
});

test("the loop falls back to the pre-prompt leaf when checkpoint creation returns nothing", async () => {
	const { controller, sentPrompts, scheduled } = createHarness({
		createResetCheckpoint() {
			return undefined;
		},
	});
	const ctx = createContext([rootUserEntry("root")], "root");

	await armAndTrigger(controller, ctx, 2, "repeat from model");
	controller.handleAgentEnd();
	await runNextScheduled(scheduled);

	assert.deepEqual(sentPrompts, ["repeat from model"]);
	assert.deepEqual(
		ctx.actions.filter((action) => action.startsWith("navigate:") || action.startsWith("editor:")),
		["navigate:root:summarize=false", "editor:"],
	);
});

test("the loop falls back to the first triggering prompt when an empty session has no checkpoint target", async () => {
	const entries: TestEntry[] = [];
	const { controller, sentPrompts, scheduled } = createHarness();
	const ctx = createContext(entries, null);

	await armAndTrigger(controller, ctx, 2, "cannot reset");
	entries.push(userEntry("trigger-user", null, "cannot reset"));
	controller.handleAgentEnd();
	await runNextScheduled(scheduled);

	assert.deepEqual(sentPrompts, ["cannot reset"]);
	assert.deepEqual(
		ctx.actions.filter((action) => action.startsWith("navigate:") || action.startsWith("editor:")),
		["navigate:trigger-user:summarize=false", "editor:"],
	);
});

test("the loop stops with an error when the reset target cannot be found", async () => {
	const { controller, sentPrompts, scheduled } = createHarness({
		createResetCheckpoint() {
			return "missing";
		},
	});
	const ctx = createContext([rootUserEntry("root")], "root");

	await armAndTrigger(controller, ctx, 2, "missing checkpoint");
	controller.handleAgentEnd();
	await runNextScheduled(scheduled);

	assert.deepEqual(sentPrompts, []);
	assert.equal(controller.getState().active, false);
	assert.ok(
		ctx.actions.includes("notify:error:Ralph Loop stopped: could not find the loop start checkpoint."),
	);
});

test("the loop stops with an error if an empty-session reset cannot find the first loop prompt", async () => {
	const { controller, sentPrompts, scheduled } = createHarness();
	const ctx = createContext([], null);

	await armAndTrigger(controller, ctx, 2, "cannot reset");
	controller.handleAgentEnd();
	await runNextScheduled(scheduled);

	assert.deepEqual(sentPrompts, []);
	assert.equal(controller.getState().active, false);
	assert.ok(
		ctx.actions.includes(
			"notify:error:Ralph Loop stopped: could not find the first loop prompt to reset context.",
		),
	);
});

test("the loop stops and notifies when context reset throws", async () => {
	const { controller, sentPrompts, scheduled } = createHarness();
	const ctx = createContext();
	ctx.navigateTree = async (targetId: string) => {
		ctx.actions.push(`navigate:${targetId}:throw`);
		throw new Error("tree unavailable");
	};

	await armAndTrigger(controller, ctx, 3, "recover cleanly");
	controller.handleAgentEnd();
	await runNextScheduled(scheduled);

	assert.deepEqual(sentPrompts, []);
	assert.equal(controller.getState().active, false);
	assert.ok(ctx.actions.includes("status:ralph-loop:"));
	assert.ok(ctx.actions.includes("notify:error:Ralph Loop stopped: context reset failed: tree unavailable"));
});

test("a stop request stops cleanly without waiting for idle again", async () => {
	const { controller, scheduled } = createHarness();
	const ctx = createContext();
	ctx.waitForIdle = async () => {
		ctx.actions.push("waitForIdle:throw");
		throw new Error("idle unavailable");
	};

	await armAndTrigger(controller, ctx, 3, "stop before waiting");
	ctx.setIdle(false);
	await controller.handleCommand("", ctx);
	controller.handleAgentEnd();
	await runNextScheduled(scheduled);

	assert.equal(controller.getState().active, false);
	assert.ok(ctx.actions.includes("notify:info:Ralph Loop stopped."));
	assert.ok(!ctx.actions.includes("waitForIdle:throw"));
});

test("the iteration count stops cleanly without waiting for idle again", async () => {
	const { controller, scheduled } = createHarness();
	const ctx = createContext();
	ctx.waitForIdle = async () => {
		ctx.actions.push("waitForIdle:throw");
		throw new Error("idle unavailable");
	};

	await armAndTrigger(controller, ctx, 1, "one shot");
	controller.handleAgentEnd();
	await runNextScheduled(scheduled);

	assert.equal(controller.getState().active, false);
	assert.ok(ctx.actions.includes("notify:info:Ralph Loop finished 1 iteration."));
	assert.ok(!ctx.actions.includes("waitForIdle:throw"));
});

test("the loop stops and notifies when waiting for idle fails before another iteration is needed", async () => {
	const { controller, scheduled } = createHarness();
	const ctx = createContext();
	ctx.waitForIdle = async () => {
		ctx.actions.push("waitForIdle:throw");
		throw new Error("idle unavailable");
	};

	await armAndTrigger(controller, ctx, 3, "recover from idle failure");
	controller.handleAgentEnd();
	await runNextScheduled(scheduled);

	assert.equal(controller.getState().active, false);
	assert.ok(ctx.actions.includes("status:ralph-loop:"));
	assert.ok(ctx.actions.includes("notify:error:Ralph Loop stopped: continuation failed: idle unavailable"));
});

test("the loop stops and notifies when scheduling a continuation fails", async () => {
	const { controller } = createHarness({
		schedule() {
			throw new Error("scheduler unavailable");
		},
	});
	const ctx = createContext();

	await armAndTrigger(controller, ctx, 3, "recover from scheduler failure");
	assert.doesNotThrow(() => controller.handleAgentEnd());

	assert.equal(controller.getState().active, false);
	assert.ok(ctx.actions.includes("status:ralph-loop:"));
	assert.ok(
		ctx.actions.includes("notify:error:Ralph Loop stopped: could not schedule continuation: scheduler unavailable"),
	);
});

test("the loop stops and notifies when starting a resent iteration fails", async () => {
	const { controller, sentPrompts, scheduled } = createHarness({
		sendUserMessage() {
			throw new Error("agent busy");
		},
	});
	const ctx = createContext();

	await armAndTrigger(controller, ctx, 2, "cannot send");
	controller.handleAgentEnd();
	await runNextScheduled(scheduled);

	assert.deepEqual(sentPrompts, ["cannot send"]);
	assert.equal(controller.getState().active, false);
	assert.ok(ctx.actions.includes("status:ralph-loop:"));
	assert.ok(ctx.actions.includes("notify:error:Ralph Loop stopped: could not start iteration: agent busy"));
});

test("the loop stops and notifies when a resent iteration rejects asynchronously", async () => {
	const { controller, sentPrompts, scheduled } = createHarness({
		sendUserMessage() {
			return Promise.reject(new Error("agent busy async"));
		},
	});
	const ctx = createContext();

	await armAndTrigger(controller, ctx, 2, "cannot send async");
	controller.handleAgentEnd();
	await runNextScheduled(scheduled);

	assert.deepEqual(sentPrompts, ["cannot send async"]);
	assert.equal(controller.getState().active, false);
	assert.ok(ctx.actions.includes("status:ralph-loop:"));
	assert.ok(ctx.actions.includes("notify:error:Ralph Loop stopped: could not start iteration: agent busy async"));
});

test("a stopped loop releases its command context", async () => {
	const { controller, scheduled } = createHarness();
	const ctx = createContext();

	await armAndTrigger(controller, ctx, 1, "one shot");
	controller.handleAgentEnd();
	await runNextScheduled(scheduled);
	ctx.actions.length = 0;
	controller.shutdown();

	assert.deepEqual(ctx.actions, []);
});

test("shutdown clears an armed loop and its status", async () => {
	const { controller } = createHarness();
	const ctx = createContext();

	await controller.handleCommand("3", ctx);
	ctx.actions.length = 0;
	controller.shutdown();

	assert.equal(controller.getState().armed, false);
	assert.ok(ctx.actions.includes("status:ralph-loop:"));
});

test("session start clears armed state and its status", async () => {
	const { controller } = createHarness();
	const ctx = createContext();

	await controller.handleCommand("3", ctx);
	ctx.actions.length = 0;
	controller.handleSessionStart(ctx);

	assert.equal(controller.getState().armed, false);
	assert.ok(ctx.actions.includes("status:ralph-loop:"));
});

test("inactive shutdown does not emit diagnostic events", () => {
	const debugEvents: string[] = [];
	const { controller } = createHarness();
	controller.setDebugLogger((event) => debugEvents.push(event.event));

	controller.shutdown();

	assert.deepEqual(debugEvents, []);
});

test("the controller emits diagnostic events for armed and active loop lifecycle decisions", async () => {
	const debugEvents: Array<{ event: string; armed: boolean; active: boolean; stopReason?: string }> = [];
	const { controller, scheduled } = createHarness();
	const ctx = createContext();
	controller.setDebugLogger((event) => debugEvents.push(event));

	await armAndTrigger(controller, ctx, 2, "diagnose me");
	controller.handleAgentEnd({
		messages: [
			{
				role: "assistant",
				stopReason: "stop",
				content: [{ type: "text", text: "done" }],
			},
		],
	});
	await runNextScheduled(scheduled);
	controller.handleAgentEnd();
	await runNextScheduled(scheduled);

	assert.deepEqual(
		debugEvents.map((event) => event.event),
		[
			"loop_armed",
			"loop_start",
			"agent_end",
			"continuation_scheduled",
			"continuation_start",
			"iteration_send_start",
			"iteration_send_succeeded",
			"agent_end",
			"continuation_scheduled",
			"continuation_start",
			"loop_stop",
		],
	);
	assert.equal(debugEvents[0]?.armed, true);
	assert.equal(debugEvents[1]?.active, true);
	assert.equal(debugEvents.find((event) => event.event === "agent_end")?.stopReason, "stop");
});
