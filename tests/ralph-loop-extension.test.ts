import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import registerRalphLoop from "../extensions/index.ts";

type RegisteredCommand = {
	description?: string;
	handler: (args: string, ctx: unknown) => Promise<void>;
};

type TestEntry = {
	type: string;
	id: string;
	parentId: string | null;
	customType?: string;
	data?: unknown;
};

type TerminalInputHandler = (data: string) => { consume?: boolean; data?: string } | undefined;

type SentUserMessage = {
	content: string | readonly unknown[];
	options: unknown;
};

function contentToPrompt(content: string | readonly unknown[]): string {
	if (typeof content === "string") {
		return content;
	}
	return content
		.filter(
			(part): part is { type: "text"; text: string } =>
				typeof part === "object" && part !== null && (part as { type?: string }).type === "text",
		)
		.map((part) => part.text ?? "")
		.join("\n");
}

function createPiHarness(
	options: {
		onAppendEntry?: (customType: string, data: unknown) => void;
		onSendUserMessage?: (
			content: string | readonly unknown[],
			options: unknown,
		) => Promise<void> | void;
	} = {},
) {
	const commands = new Map<string, RegisteredCommand>();
	const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => Promise<void> | void>>();
	const events: string[] = [];
	const sentPrompts: string[] = [];
	const sentMessages: SentUserMessage[] = [];
	const appendedEntries: Array<{ customType: string; data: unknown }> = [];
	const pi = {
		appendEntry(customType: string, data: unknown) {
			events.push(`append:${customType}`);
			appendedEntries.push({ customType, data });
			options.onAppendEntry?.(customType, data);
		},
		registerCommand(name: string, command: RegisteredCommand) {
			commands.set(name, command);
		},
		on(eventName: string, handler: (event: unknown, ctx: unknown) => Promise<void> | void) {
			const existing = handlers.get(eventName) ?? [];
			existing.push(handler);
			handlers.set(eventName, existing);
		},
		sendUserMessage(content: string | readonly unknown[], sendOptions?: unknown) {
			const prompt = contentToPrompt(content);
			events.push(`send:${prompt}`);
			sentPrompts.push(prompt);
			sentMessages.push({ content, options: sendOptions });
			return options.onSendUserMessage?.(content, sendOptions);
		},
	};
	return { pi, appendedEntries, commands, events, handlers, sentMessages, sentPrompts };
}

type PiHarness = ReturnType<typeof createPiHarness>;

async function dispatch(harness: PiHarness, eventName: string, event: unknown, ctx: unknown) {
	for (const handler of harness.handlers.get(eventName) ?? []) {
		await handler(event, ctx);
	}
}

function flushScheduled() {
	return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function createEntryStore(initialEntries: TestEntry[] = [{ type: "message", id: "root", parentId: null }]) {
	const entries = initialEntries;
	let leafId: string | null = entries.at(-1)?.id ?? null;
	return {
		entries,
		getLeafId: () => leafId,
		onAppendEntry(customType: string, data: unknown) {
			const id = `entry-${entries.length}`;
			entries.push({ type: "custom", customType, data, id, parentId: leafId });
			leafId = id;
		},
	};
}

function createCommandContext(
	options: {
		entries?: TestEntry[];
		getLeafId?: () => string | null;
		terminalInputHandlers?: TerminalInputHandler[];
		cwd?: string;
	} = {},
) {
	const actions: string[] = [];
	let abortCount = 0;
	let idle = true;
	let pendingMessages = false;
	const entries = options.entries ?? [];
	const ctx = {
		actions,
		setIdle(value: boolean) {
			idle = value;
		},
		setPendingMessages(value: boolean) {
			pendingMessages = value;
		},
		getAbortCount() {
			return abortCount;
		},
		cwd: options.cwd ?? process.cwd(),
		isIdle: () => idle,
		hasPendingMessages: () => pendingMessages,
		abort() {
			abortCount++;
			actions.push("abort");
		},
		waitForIdle: async () => {},
		sessionManager: {
			getLeafId: () => options.getLeafId?.() ?? null,
			getEntries: () => entries,
			getBranch: () => entries,
		},
		navigateTree: async (targetId: string, navOptions: { summarize?: boolean }) => {
			actions.push(`navigate:${targetId}:summarize=${String(navOptions.summarize)}`);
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
			onTerminalInput(handler: TerminalInputHandler) {
				options.terminalInputHandlers?.push(handler);
				actions.push("terminal-input:registered");
				return () => actions.push("terminal-input:unregistered");
			},
		},
	};
	return ctx;
}

test("registers the /loop command and removes /loop-settings", () => {
	const { pi, commands } = createPiHarness();

	registerRalphLoop(pi as never);

	const command = commands.get("loop");
	assert.ok(command, "expected /loop to be registered");
	assert.equal(command.description, "Arm a bounded loop with /loop <iterations>; the next message starts it");
	assert.equal(typeof command.handler, "function");
	assert.equal(commands.has("loop-settings"), false, "expected /loop-settings to be removed");
});

test("registers lifecycle handlers for input, before_agent_start, session_start, agent_end, and session_shutdown", () => {
	const { pi, handlers } = createPiHarness();

	registerRalphLoop(pi as never);

	assert.equal(handlers.get("input")?.length, 1);
	assert.equal(handlers.get("before_agent_start")?.length, 1);
	assert.equal(handlers.get("session_start")?.length, 1);
	assert.equal(handlers.get("agent_end")?.length, 1);
	assert.equal(handlers.get("session_shutdown")?.length, 1);
});

test("/loop 3 arms without sending a prompt or creating a checkpoint", async () => {
	const { pi, appendedEntries, commands, sentPrompts } = createPiHarness();
	registerRalphLoop(pi as never);
	const command = commands.get("loop");
	assert.ok(command);
	const ctx = createCommandContext();

	await command.handler("3", ctx);

	assert.deepEqual(sentPrompts, []);
	assert.deepEqual(appendedEntries, []);
	assert.ok(ctx.actions.includes("status:ralph-loop:warning:Loop armed: 3"));
	assert.ok(ctx.actions.includes("notify:info:Ralph Loop armed for 3 iterations. Send a message to start."));
});

test("/loop rejects invalid iteration counts", async () => {
	const { pi, commands } = createPiHarness();
	registerRalphLoop(pi as never);
	const command = commands.get("loop");
	assert.ok(command);
	const ctx = createCommandContext();

	await command.handler("0", ctx);

	assert.ok(ctx.actions.includes("notify:warning:Usage: /loop <iterations> (positive integer)"));
	assert.ok(!ctx.actions.some((action) => action.startsWith("status:")));
});

test("/loop without arguments disarms an armed loop", async () => {
	const { pi, commands } = createPiHarness();
	registerRalphLoop(pi as never);
	const command = commands.get("loop");
	assert.ok(command);
	const ctx = createCommandContext();

	await command.handler("3", ctx);
	ctx.actions.length = 0;
	await command.handler("", ctx);

	assert.ok(ctx.actions.includes("status:ralph-loop:"));
	assert.ok(ctx.actions.includes("notify:info:Ralph Loop disarmed."));
});

test("/loop without arguments shows usage when idle and unarmed", async () => {
	const { pi, commands } = createPiHarness();
	registerRalphLoop(pi as never);
	const command = commands.get("loop");
	assert.ok(command);
	const ctx = createCommandContext();

	await command.handler("", ctx);

	assert.ok(ctx.actions.includes("notify:warning:Usage: /loop <iterations>"));
});

test("a normal message starts an armed loop and subsequent iterations reset and resend it", async () => {
	const store = createEntryStore();
	const harness = createPiHarness({ onAppendEntry: store.onAppendEntry });
	registerRalphLoop(harness.pi as never);
	const command = harness.commands.get("loop");
	assert.ok(command);
	const ctx = createCommandContext({ entries: store.entries, getLeafId: store.getLeafId });

	await command.handler("2", ctx);
	await dispatch(harness, "input", { type: "input", text: "ship it", source: "interactive" }, ctx);
	await dispatch(harness, "before_agent_start", {
		type: "before_agent_start",
		messageType: "user",
		prompt: "ship it",
	}, ctx);

	assert.deepEqual(harness.appendedEntries, [
		{ customType: "ralph-loop-checkpoint", data: { iterationCount: 2, prompt: "ship it" } },
	]);
	assert.deepEqual(harness.sentPrompts, []);
	assert.ok(ctx.actions.includes("status:ralph-loop:warning:Loop 1/2"));

	ctx.actions.length = 0;
	await dispatch(harness, "agent_end", {}, ctx);
	await flushScheduled();

	assert.deepEqual(harness.sentPrompts, ["ship it"]);
	assert.deepEqual(harness.sentMessages, [{ content: "ship it", options: { expandPromptTemplates: true } }]);
	assert.ok(ctx.actions.includes("navigate:entry-1:summarize=false"));
	assert.ok(ctx.actions.includes("editor:"));
});

test("later iterations repeat raw skill/template text and attached images with expansion enabled", async () => {
	const store = createEntryStore();
	const harness = createPiHarness({ onAppendEntry: store.onAppendEntry });
	registerRalphLoop(harness.pi as never);
	const command = harness.commands.get("loop");
	assert.ok(command);
	const ctx = createCommandContext({ entries: store.entries, getLeafId: store.getLeafId });
	const image = { type: "image", source: { type: "base64", mediaType: "image/png", data: "abc" } };

	await command.handler("2", ctx);
	await dispatch(harness, "input", {
		type: "input",
		text: "/skill:tdd do it",
		images: [image],
		source: "interactive",
	}, ctx);
	await dispatch(harness, "before_agent_start", {
		type: "before_agent_start",
		messageType: "user",
		prompt: "/skill:tdd do it",
		images: [image],
	}, ctx);
	await dispatch(harness, "agent_end", {}, ctx);
	await flushScheduled();

	assert.deepEqual(harness.sentMessages, [
		{
			content: [{ type: "text", text: "/skill:tdd do it" }, image],
			options: { expandPromptTemplates: true },
		},
	]);
});

test("/loop 1 ends the loop when the first agent run finishes", async () => {
	const store = createEntryStore();
	const harness = createPiHarness({ onAppendEntry: store.onAppendEntry });
	registerRalphLoop(harness.pi as never);
	const command = harness.commands.get("loop");
	assert.ok(command);
	const ctx = createCommandContext({ entries: store.entries, getLeafId: store.getLeafId });

	await command.handler("1", ctx);
	await dispatch(harness, "input", { type: "input", text: "one shot", source: "interactive" }, ctx);
	await dispatch(harness, "before_agent_start", {
		type: "before_agent_start",
		messageType: "user",
		prompt: "one shot",
	}, ctx);
	ctx.actions.length = 0;
	await dispatch(harness, "agent_end", {}, ctx);
	await flushScheduled();

	assert.deepEqual(harness.sentPrompts, []);
	assert.ok(ctx.actions.includes("notify:info:Ralph Loop finished 1 iteration."));
	assert.ok(ctx.actions.includes("status:ralph-loop:"));
});

test("the extension catches async send failures on continuation", async () => {
	const store = createEntryStore();
	const harness = createPiHarness({
		onAppendEntry: store.onAppendEntry,
		onSendUserMessage() {
			return Promise.reject(new Error("adapter send failed"));
		},
	});
	registerRalphLoop(harness.pi as never);
	const command = harness.commands.get("loop");
	assert.ok(command);
	const ctx = createCommandContext({ entries: store.entries, getLeafId: store.getLeafId });

	await command.handler("2", ctx);
	await dispatch(harness, "input", { type: "input", text: "ship it", source: "interactive" }, ctx);
	await dispatch(harness, "before_agent_start", {
		type: "before_agent_start",
		messageType: "user",
		prompt: "ship it",
	}, ctx);
	ctx.actions.length = 0;
	await dispatch(harness, "agent_end", {}, ctx);
	await flushScheduled();

	assert.ok(ctx.actions.includes("status:ralph-loop:"));
	assert.ok(
		ctx.actions.includes("notify:error:Ralph Loop stopped: could not start iteration: adapter send failed"),
	);
});

test("Escape terminal input stops an active loop and aborts the agent", async () => {
	for (const escapeInput of ["\x1b", "\x1b[27u"]) {
		const terminalInputHandlers: TerminalInputHandler[] = [];
		const store = createEntryStore();
		const harness = createPiHarness({ onAppendEntry: store.onAppendEntry });
		registerRalphLoop(harness.pi as never);
		const ctx = createCommandContext({
			entries: store.entries,
			getLeafId: store.getLeafId,
			terminalInputHandlers,
		});
		const loopCommand = harness.commands.get("loop");
		assert.ok(loopCommand);

		await dispatch(harness, "session_start", {}, ctx);
		await loopCommand.handler("3", ctx);
		await dispatch(harness, "input", { type: "input", text: "ship it", source: "interactive" }, ctx);
		await dispatch(harness, "before_agent_start", {
			type: "before_agent_start",
			messageType: "user",
			prompt: "ship it",
		}, ctx);
		ctx.actions.length = 0;
		terminalInputHandlers[0]?.(escapeInput);
		await dispatch(harness, "agent_end", {}, ctx);

		assert.deepEqual(harness.sentPrompts, []);
		assert.equal(ctx.getAbortCount(), 1);
		assert.ok(ctx.actions.includes("abort"));
		assert.ok(ctx.actions.includes("status:ralph-loop:"));
		assert.ok(ctx.actions.includes("notify:info:Ralph Loop stopped."));
	}
});

test("/loop writes diagnostic events to the project log file", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "ralph-loop-test-"));
	try {
		const store = createEntryStore();
		const harness = createPiHarness({ onAppendEntry: store.onAppendEntry });
		registerRalphLoop(harness.pi as never);
		const command = harness.commands.get("loop");
		assert.ok(command);
		const ctx = createCommandContext({ cwd, entries: store.entries, getLeafId: store.getLeafId });

		await command.handler("1", ctx);
		await dispatch(harness, "input", { type: "input", text: "ship it", source: "interactive" }, ctx);
		await dispatch(harness, "before_agent_start", {
			type: "before_agent_start",
			messageType: "user",
			prompt: "ship it",
		}, ctx);
		await dispatch(harness, "agent_end", {}, ctx);
		await flushScheduled();

		const logText = await readFile(join(cwd, ".pi", "ralph-loop-debug.jsonl"), "utf8");
		const events = logText
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { event: string; prompt?: string; armed?: boolean; active?: boolean });

		assert.deepEqual(
			events.map((event) => event.event),
			[
				"loop_armed",
				"loop_start",
				"agent_end",
				"continuation_scheduled",
				"continuation_start",
				"loop_stop",
			],
		);
		assert.equal(events[0]?.armed, true);
		assert.equal(events[1]?.active, true);
		assert.equal(events[1]?.prompt, "ship it");
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("unused sessions do not create a diagnostic log file", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "ralph-loop-unused-test-"));
	try {
		const harness = createPiHarness();
		registerRalphLoop(harness.pi as never);
		const ctx = createCommandContext({ cwd });

		await dispatch(harness, "session_start", {}, ctx);
		await dispatch(harness, "session_shutdown", {}, ctx);

		await assert.rejects(access(join(cwd, ".pi", "ralph-loop-debug.jsonl")), { code: "ENOENT" });
		await assert.rejects(access(join(cwd, ".pi")), { code: "ENOENT" });
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});
