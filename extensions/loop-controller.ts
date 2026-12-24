export const LOOP_CHECKPOINT_CUSTOM_TYPE = "ralph-loop-checkpoint";
export const STATUS_KEY = "ralph-loop";

type NotifyType = "info" | "warning" | "error";
type LoopTheme = {
	fg(color: "warning", text: string): string;
};

type LoopContentPart = { type: string; text?: string };

type LoopEntry = {
	type: string;
	id: string;
	parentId: string | null;
	message?: {
		role?: string;
		content?: string | LoopContentPart[];
	};
};

type LoopAgentMessage = {
	role?: string;
	stopReason?: string;
	errorMessage?: string;
	content?: string | LoopContentPart[];
};

export type LoopAgentEndEventLike = {
	messages?: LoopAgentMessage[];
};

export type LoopInputEventLike = {
	text: string;
	images?: readonly unknown[];
	source?: string;
};

export type RalphLoopDebugEvent = {
	timestamp: string;
	event: string;
	armed: boolean;
	active: boolean;
	prompt: string;
	iterationsStarted: number;
	iterationCount: number;
	stopRequested: boolean;
	message?: string;
	notifyType?: NotifyType;
	errorMessage?: string;
	stopReason?: string;
	assistantPreview?: string;
	toolCallCount?: number;
	toolResultCount?: number;
};

type ResetTarget =
	| { kind: "entry"; id: string }
	| { kind: "firstLoopPrompt"; prompt: string };

export type LoopSessionContextLike = {
	sessionManager: {
		getLeafId(): string | null;
		getEntries(): LoopEntry[];
	};
};

export type LoopUiContextLike = {
	ui: {
		theme: LoopTheme;
		notify(message: string, type?: NotifyType): void;
		setStatus(key: string, text: string | undefined): void;
		setEditorText(text: string): void;
	};
};

export type LoopCommandContextLike = LoopSessionContextLike &
	LoopUiContextLike & {
		isIdle(): boolean;
		hasPendingMessages(): boolean;
		waitForIdle(): Promise<void>;
		navigateTree(targetId: string, options: { summarize: boolean }): Promise<{ cancelled: boolean }>;
	};

export type LoopInputContextLike = {
	isIdle(): boolean;
};

export type LoopInterruptContextLike = {
	abort(): void;
};

export type RalphLoopControllerOptions = {
	createResetCheckpoint?(
		ctx: LoopSessionContextLike,
		prompt: string,
		iterationCount: number,
	): string | undefined;
	sendUserMessage(prompt: string, images?: readonly unknown[]): Promise<void> | void;
	schedule(task: () => Promise<void> | void): void;
	logDebug?(event: RalphLoopDebugEvent): void;
};

export type RalphLoopState = {
	armed: boolean;
	active: boolean;
	prompt: string;
	iterationsStarted: number;
	iterationCount: number;
	stopRequested: boolean;
};

type ActiveLoopState = {
	active: boolean;
	prompt: string;
	images?: readonly unknown[];
	iterationsStarted: number;
	iterationCount: number;
	stopRequested: boolean;
};

type ArmedLoopState = {
	iterationCount: number;
	context: LoopCommandContextLike;
};

type PendingTrigger = {
	prompt: string;
	images?: readonly unknown[];
};

export function parseIterationCount(input: string): number | undefined {
	const trimmed = input.trim();
	if (!/^[1-9]\d*$/.test(trimmed)) {
		return undefined;
	}

	const value = Number(trimmed);
	return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function isUserEntry(entry: LoopEntry): boolean {
	return entry.type === "message" && entry.message?.role === "user";
}

function contentToText(content: NonNullable<LoopEntry["message"]>["content"] | undefined): string {
	if (typeof content === "string") {
		return content;
	}
	if (!Array.isArray(content)) {
		return "";
	}
	return content
		.filter((part) => part.type === "text")
		.map((part) => part.text ?? "")
		.join("");
}

function errorToMessage(error: unknown): string {
	if (error instanceof Error) {
		return error.message || error.name || "Error";
	}
	try {
		return String(error) || "Unknown error";
	} catch {
		return "Unknown error";
	}
}

export class RalphLoopController {
	private armed: ArmedLoopState | undefined;
	private pendingTrigger: PendingTrigger | undefined;
	private readonly createResetCheckpoint: RalphLoopControllerOptions["createResetCheckpoint"];
	private readonly sendUserMessage: (
		prompt: string,
		images?: readonly unknown[],
	) => Promise<void> | void;
	private readonly schedule: (task: () => Promise<void> | void) => void;
	private debugLogger: ((event: RalphLoopDebugEvent) => void) | undefined;
	private context: LoopCommandContextLike | undefined;
	private continuationScheduled = false;
	private resetTarget: ResetTarget | undefined;
	private entryIdsAtStart = new Set<string>();
	private state: ActiveLoopState;

	constructor(options: RalphLoopControllerOptions) {
		this.createResetCheckpoint = options.createResetCheckpoint;
		this.sendUserMessage = options.sendUserMessage;
		this.schedule = options.schedule;
		this.debugLogger = options.logDebug;
		this.state = this.createInactiveState();
	}

	setDebugLogger(logger: ((event: RalphLoopDebugEvent) => void) | undefined): void {
		this.debugLogger = logger;
	}

	getState(): RalphLoopState {
		if (this.state.active) {
			return {
				armed: false,
				active: true,
				prompt: this.state.prompt,
				iterationsStarted: this.state.iterationsStarted,
				iterationCount: this.state.iterationCount,
				stopRequested: this.state.stopRequested,
			};
		}
		if (this.armed) {
			return {
				armed: true,
				active: false,
				prompt: "",
				iterationsStarted: 0,
				iterationCount: this.armed.iterationCount,
				stopRequested: false,
			};
		}
		return {
			armed: false,
			active: false,
			prompt: "",
			iterationsStarted: 0,
			iterationCount: 0,
			stopRequested: false,
		};
	}

	interrupt(ctx: LoopInterruptContextLike): boolean {
		if (!this.state.active) {
			return false;
		}

		try {
			ctx.abort();
		} finally {
			this.stop("Ralph Loop stopped.", "info");
		}
		return true;
	}

	handleSessionStart(ctx: LoopSessionContextLike & LoopUiContextLike): void {
		const hadState = this.armed !== undefined || this.state.active;
		this.armed = undefined;
		this.pendingTrigger = undefined;
		this.state = this.createInactiveState();
		this.context = undefined;
		this.resetTarget = undefined;
		this.entryIdsAtStart = new Set<string>();
		this.continuationScheduled = false;
		if (hadState) {
			ctx.ui.setStatus(STATUS_KEY, undefined);
		}
	}

	handleInput(event: LoopInputEventLike, ctx: LoopInputContextLike): void {
		if (!this.armed || event.source === "extension") {
			return;
		}
		if (!ctx.isIdle()) {
			return;
		}
		const hasText = event.text.trim().length > 0;
		const hasImages = (event.images?.length ?? 0) > 0;
		if (!hasText && !hasImages) {
			return;
		}
		this.pendingTrigger = {
			prompt: event.text,
			images: event.images ? [...event.images] : undefined,
		};
	}

	handleBeforeAgentStart(
		event: { type?: string; messageType?: string; prompt?: string } | undefined,
		ctx: LoopSessionContextLike & LoopUiContextLike,
	): boolean {
		if (event?.messageType && event.messageType !== "user") {
			this.pendingTrigger = undefined;
			return false;
		}
		if (!this.armed || !this.pendingTrigger) {
			return false;
		}

		const armed = this.armed;
		const trigger = this.pendingTrigger;
		this.pendingTrigger = undefined;

		const entriesAtStart = ctx.sessionManager.getEntries();
		const entryIdsAtStart = new Set(entriesAtStart.map((entry) => entry.id));
		const startLeafId = ctx.sessionManager.getLeafId();
		let checkpointId: string | undefined;
		try {
			checkpointId = this.createResetCheckpoint?.(ctx, trigger.prompt, armed.iterationCount);
		} catch (error) {
			const errorMessage = errorToMessage(error);
			this.emitDebug({
				event: "loop_start_failed",
				errorMessage,
				message: `Ralph Loop could not start: reset checkpoint failed: ${errorMessage}`,
				notifyType: "error",
			});
			this.armed = undefined;
			ctx.ui.setStatus(STATUS_KEY, undefined);
			ctx.ui.notify(`Ralph Loop could not start: reset checkpoint failed: ${errorMessage}`, "error");
			return false;
		}

		this.armed = undefined;
		this.resetTarget = checkpointId
			? { kind: "entry", id: checkpointId }
			: startLeafId
				? { kind: "entry", id: startLeafId }
				: { kind: "firstLoopPrompt", prompt: trigger.prompt };
		this.entryIdsAtStart = entryIdsAtStart;
		this.context = armed.context;
		this.state = {
			active: true,
			prompt: trigger.prompt,
			images: trigger.images,
			iterationsStarted: 1,
			iterationCount: armed.iterationCount,
			stopRequested: false,
		};
		ctx.ui.setStatus(
			STATUS_KEY,
			ctx.ui.theme.fg("warning", `Loop ${this.state.iterationsStarted}/${this.state.iterationCount}`),
		);
		this.emitDebug({ event: "loop_start" });
		return true;
	}

	async handleCommand(args: string, ctx: LoopCommandContextLike): Promise<void> {
		if (this.state.active) {
			if (args.trim()) {
				ctx.ui.notify("Ralph Loop is already active. Run /loop to stop it.", "warning");
				return;
			}
			this.context = ctx;
			this.state.stopRequested = true;
			if (ctx.isIdle() && !this.continuationScheduled) {
				this.stop("Ralph Loop stopped.", "info");
				return;
			}
			ctx.ui.notify("Ralph Loop will stop after the current run finishes.", "info");
			return;
		}

		const trimmed = args.trim();
		if (!trimmed) {
			if (this.armed) {
				this.disarm(ctx, "Ralph Loop disarmed.", "info");
				return;
			}
			ctx.ui.notify("Usage: /loop <iterations>", "warning");
			return;
		}

		const iterationCount = parseIterationCount(trimmed);
		if (iterationCount === undefined) {
			ctx.ui.notify("Usage: /loop <iterations> (positive integer)", "warning");
			return;
		}

		if (!ctx.isIdle()) {
			ctx.ui.notify("Ralph Loop can only be armed while the agent is idle.", "warning");
			return;
		}

		if (ctx.hasPendingMessages()) {
			ctx.ui.notify("Ralph Loop can only be armed when no messages are queued.", "warning");
			return;
		}

		this.armed = { iterationCount, context: ctx };
		this.pendingTrigger = undefined;
		ctx.ui.setStatus(
			STATUS_KEY,
			ctx.ui.theme.fg("warning", `Loop armed: ${iterationCount}`),
		);
		this.emitDebug({ event: "loop_armed" });
		ctx.ui.notify(
			`Ralph Loop armed for ${iterationCount} iteration${iterationCount === 1 ? "" : "s"}. Send a message to start.`,
			"info",
		);
	}

	handleAgentEnd(event?: LoopAgentEndEventLike): void {
		if (!this.state.active || this.continuationScheduled) {
			return;
		}

		this.emitAgentEndDebug(event);
		this.continuationScheduled = true;
		this.emitDebug({ event: "continuation_scheduled" });
		try {
			this.schedule(async () => {
				this.continuationScheduled = false;
				try {
					await this.continueAfterAgentEnd();
				} catch (error) {
					this.stop(`Ralph Loop stopped: continuation failed: ${errorToMessage(error)}`, "error");
				}
			});
		} catch (error) {
			this.stop(`Ralph Loop stopped: could not schedule continuation: ${errorToMessage(error)}`, "error");
		}
	}

	shutdown(): void {
		if (this.state.active) {
			this.stop(undefined, "info");
		}
		if (this.armed) {
			const context = this.armed.context;
			this.armed = undefined;
			this.pendingTrigger = undefined;
			context.ui.setStatus(STATUS_KEY, undefined);
		}
	}

	private disarm(ctx: LoopUiContextLike, message: string | undefined, type: NotifyType): void {
		if (!this.armed) {
			return;
		}
		this.emitDebug({ event: "loop_disarmed", message, notifyType: type });
		this.armed = undefined;
		this.pendingTrigger = undefined;
		ctx.ui.setStatus(STATUS_KEY, undefined);
		if (message) {
			ctx.ui.notify(message, type);
		}
	}

	private async continueAfterAgentEnd(): Promise<void> {
		const ctx = this.context;
		if (!this.state.active || !ctx) {
			return;
		}

		this.emitDebug({ event: "continuation_start" });
		if (this.stopIfCannotContinue(ctx)) {
			return;
		}

		await ctx.waitForIdle();

		if (!this.state.active || this.stopIfCannotContinue(ctx)) {
			return;
		}

		const resetSucceeded = await this.resetActiveContext(ctx);
		if (!resetSucceeded) {
			return;
		}

		if (this.stopIfCannotContinue(ctx)) {
			return;
		}

		await this.startNextIteration(ctx);
	}

	private stopIfCannotContinue(ctx: LoopCommandContextLike): boolean {
		return this.stopIfNoFurtherIterationsNeeded() || this.stopIfQueuedMessages(ctx);
	}

	private stopIfNoFurtherIterationsNeeded(): boolean {
		if (this.state.stopRequested) {
			this.stop("Ralph Loop stopped.", "info");
			return true;
		}

		if (this.state.iterationsStarted >= this.state.iterationCount) {
			const count = this.state.iterationCount;
			this.stop(`Ralph Loop finished ${count} iteration${count === 1 ? "" : "s"}.`, "info");
			return true;
		}

		return false;
	}

	private stopIfQueuedMessages(ctx: LoopCommandContextLike): boolean {
		if (!ctx.hasPendingMessages()) {
			return false;
		}

		this.stop("Ralph Loop stopped: another message is queued.", "warning");
		return true;
	}

	private async resetActiveContext(ctx: LoopCommandContextLike): Promise<boolean> {
		const resetTargetId = this.resolveResetTargetId(ctx);
		if (!resetTargetId) {
			return false;
		}

		let result: { cancelled: boolean };
		try {
			result = await ctx.navigateTree(resetTargetId, { summarize: false });
		} catch (error) {
			this.stop(`Ralph Loop stopped: context reset failed: ${errorToMessage(error)}`, "error");
			return false;
		}

		if (result.cancelled) {
			this.stop("Ralph Loop stopped: context reset was cancelled.", "warning");
			return false;
		}

		ctx.ui.setEditorText("");
		return true;
	}

	private resolveResetTargetId(ctx: LoopCommandContextLike): string | undefined {
		const entries = ctx.sessionManager.getEntries();
		const resetTarget = this.resetTarget;
		if (!resetTarget) {
			this.stop("Ralph Loop stopped: could not find the loop start checkpoint.", "error");
			return undefined;
		}

		if (resetTarget.kind === "entry") {
			if (entries.some((entry) => entry.id === resetTarget.id)) {
				return resetTarget.id;
			}
			this.stop("Ralph Loop stopped: could not find the loop start checkpoint.", "error");
			return undefined;
		}

		const firstLoopPrompt = entries.find(
			(entry) =>
				!this.entryIdsAtStart.has(entry.id) &&
				isUserEntry(entry) &&
				contentToText(entry.message?.content).trim() === resetTarget.prompt,
		);
		if (!firstLoopPrompt) {
			this.stop("Ralph Loop stopped: could not find the first loop prompt to reset context.", "error");
			return undefined;
		}
		return firstLoopPrompt.id;
	}

	private async startNextIteration(ctx: LoopCommandContextLike): Promise<void> {
		if (!this.state.active) {
			return;
		}

		this.state.iterationsStarted += 1;
		ctx.ui.setStatus(
			STATUS_KEY,
			ctx.ui.theme.fg("warning", `Loop ${this.state.iterationsStarted}/${this.state.iterationCount}`),
		);
		this.emitDebug({ event: "iteration_send_start" });
		try {
			await this.sendUserMessage(this.state.prompt, this.state.images);
			this.emitDebug({ event: "iteration_send_succeeded" });
		} catch (error) {
			this.emitDebug({ event: "iteration_send_failed", errorMessage: errorToMessage(error) });
			this.stop(`Ralph Loop stopped: could not start iteration: ${errorToMessage(error)}`, "error");
		}
	}

	private stop(message: string | undefined, type: NotifyType): void {
		const ctx = this.context;
		const wasActive = this.state.active;
		if (wasActive) {
			this.emitDebug({ event: "loop_stop", message, notifyType: type });
		}
		this.state = this.createInactiveState();
		this.continuationScheduled = false;
		this.resetTarget = undefined;
		this.entryIdsAtStart = new Set<string>();
		this.context = undefined;
		if (ctx) {
			ctx.ui.setStatus(STATUS_KEY, undefined);
			if (message) {
				ctx.ui.notify(message, type);
			}
		}
	}

	private createInactiveState(): ActiveLoopState {
		return {
			active: false,
			prompt: "",
			images: undefined,
			iterationsStarted: 0,
			iterationCount: 0,
			stopRequested: false,
		};
	}

	private emitDebug(details: Omit<RalphLoopDebugEvent, keyof RalphLoopState | "timestamp">): void {
		if (!this.debugLogger) {
			return;
		}

		try {
			this.debugLogger({
				timestamp: new Date().toISOString(),
				...this.getState(),
				...details,
			});
		} catch {
			// Diagnostic logging must not affect loop control flow.
		}
	}

	private emitAgentEndDebug(event: LoopAgentEndEventLike | undefined): void {
		const messages = event?.messages ?? [];
		const assistant = [...messages].reverse().find((message) => message.role === "assistant");
		const content = assistant?.content;
		const contentParts = Array.isArray(content) ? content : [];
		this.emitDebug({
			event: "agent_end",
			stopReason: assistant?.stopReason ?? "stop",
			errorMessage: assistant?.errorMessage,
			assistantPreview: contentToText(content).trim().slice(0, 500),
			toolCallCount: contentParts.filter((part) => part.type === "toolCall").length,
			toolResultCount: messages.filter((message) => message.role === "toolResult").length,
		});
	}
}
