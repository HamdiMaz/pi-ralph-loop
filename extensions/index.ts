import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import {
	LOOP_CHECKPOINT_CUSTOM_TYPE,
	RalphLoopController,
	type RalphLoopDebugEvent,
} from "./loop-controller.ts";

const ESCAPE_KEY = "escape";
const DEBUG_LOG_FILE = join(".pi", "ralph-loop-debug.jsonl");

function writeDebugEvent(cwd: string, event: RalphLoopDebugEvent): void {
	try {
		const logPath = join(cwd, DEBUG_LOG_FILE);
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		appendFileSync(logPath, `${JSON.stringify(event)}\n`, "utf8");
	} catch (error) {
		console.error("Ralph Loop debug logging failed:", error);
	}
}

export default function registerRalphLoop(pi: ExtensionAPI): void {
	let unregisterEscapeInterrupt: (() => void) | undefined;
	let currentCwd = process.cwd();
	const rememberCwd = (ctx: ExtensionContext) => {
		currentCwd = ctx.cwd;
	};
	const controller = new RalphLoopController({
		createResetCheckpoint(ctx, prompt, iterationCount) {
			const previousLeafId = ctx.sessionManager.getLeafId();
			pi.appendEntry(LOOP_CHECKPOINT_CUSTOM_TYPE, { iterationCount, prompt });
			const checkpointId = ctx.sessionManager.getLeafId();
			return checkpointId && checkpointId !== previousLeafId ? checkpointId : undefined;
		},
		sendUserMessage(prompt, images) {
			const options = { expandPromptTemplates: true } as unknown as Parameters<
				typeof pi.sendUserMessage
			>[1];
			if (images && images.length > 0) {
				const content = [{ type: "text", text: prompt }, ...images] as unknown as Parameters<
					typeof pi.sendUserMessage
				>[0];
				return pi.sendUserMessage(content, options) as unknown as Promise<void> | void;
			}
			return pi.sendUserMessage(prompt, options) as unknown as Promise<void> | void;
		},
		schedule(task) {
			void Promise.resolve()
				.then(task)
				.catch((error) => {
					console.error("Ralph Loop continuation failed:", error);
				});
		},
		logDebug(event) {
			writeDebugEvent(currentCwd, event);
		},
	});

	const registerEscapeInterrupt = (ctx: ExtensionContext) => {
		unregisterEscapeInterrupt?.();
		unregisterEscapeInterrupt = ctx.ui.onTerminalInput((data) => {
			if (matchesKey(data, ESCAPE_KEY)) {
				controller.interrupt(ctx);
			}
			return undefined;
		});
	};

	pi.registerCommand("loop", {
		description: "Arm a bounded loop with /loop <iterations>; the next message starts it",
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			rememberCwd(ctx);
			await controller.handleCommand(args, ctx);
		},
	});

	pi.on("input", (event, ctx) => {
		rememberCwd(ctx);
		controller.handleInput(event, ctx);
	});

	pi.on("before_agent_start", (event, ctx) => {
		rememberCwd(ctx);
		controller.handleBeforeAgentStart(event, ctx);
	});

	pi.on("session_start", (_event, ctx) => {
		rememberCwd(ctx);
		controller.handleSessionStart(ctx);
		registerEscapeInterrupt(ctx);
	});

	pi.on("agent_end", (event, ctx) => {
		rememberCwd(ctx);
		controller.handleAgentEnd(event);
	});

	pi.on("session_shutdown", () => {
		unregisterEscapeInterrupt?.();
		unregisterEscapeInterrupt = undefined;
		controller.shutdown();
	});
}
