/**
 * Maps OMP's stateless "stream one model step" calls onto stateful ACP conversations.
 *
 * One agy process serves all OMP sessions; each OMP session has one ACP session. An ACP prompt can span
 * several OMP steps: when agy calls an OMP tool, the step ends with `toolUse`, the MCP call stays open
 * ("parked"), and the next step brings the result.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, errorText, RpcError, type ConfigOption, type Json, type PromptBlock, type SessionInfo } from "./acp.ts";
import { AWAIT_TOOL, ToolBridge, ToolEndpoint, type ToolResult, type ToolSpec } from "./bridge.ts";
import { readJson, writeJson } from "./catalog.ts";
import { describe, isBridgeCall, judge, type Rules } from "./permissions.ts";

/** What the OMP side supplies; tests supply their own. */
export type Host = {
	createStream(): any;
	toolSpec(tool: any): ToolSpec;
	rules(): Rules | undefined;
	/** The live OMP session with this id, if known. */
	session(id: string): { hasTools(): boolean; planMode(): boolean; ask(question: string, signal: AbortSignal): Promise<boolean> } | undefined;
};
export type BackendOptions = { stateDir: string; findBinary(): string; bridgeName: string; replyWithinMs?: number; batchMs?: number; parkedMs?: number };

type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number; reasoning: number };
type TurnEvent =
	| { type: "text" | "thinking"; text: string; group?: string }
	| { type: "note"; text: string }
	| { type: "call"; id: string; name: string; args: Json }
	| { type: "end"; stopReason?: string; error?: unknown }
	| { type: "abort" };

const NO_USAGE: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
/** agy limits the text of one message to about 188,000 bytes; a handoff shares that with the new message. */
const MESSAGE_BYTES = 180_000;
const HANDOFF_MIN_BYTES = 40_000;
const HANDOFF_IMAGES = 10;
const SETTLE_MS = 5_000;
const STEER_SETTLE_MS = 10_000;

const lastIndex = (messages: Json[], roles: string[]) => messages.findLastIndex(message => roles.includes(message.role));
const bytes = (text: string) => Buffer.byteLength(text);
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("base64url").slice(0, 22);
const within = <T>(promise: Promise<T>, ms: number): Promise<boolean> => {
	let timer: NodeJS.Timeout;
	const late = new Promise<boolean>(resolve => (timer = setTimeout(resolve, ms, false)));
	return Promise.race([promise.then(() => true, () => true), late]).finally(() => clearTimeout(timer));
};

function parts(message: Json): PromptBlock[] {
	if (typeof message.content === "string") return message.content ? [{ type: "text", text: message.content }] : [];
	return (message.content ?? []).flatMap((part: Json): PromptBlock[] => {
		if (part.type === "text" && part.text) return [{ type: "text", text: part.text }];
		if (part.type === "image") return [{ type: "image", data: part.data, mimeType: part.mimeType }];
		return [];
	});
}
const plain = (message: Json) => parts(message).map(part => (part.type === "text" ? part.text : "[image]")).join("\n");
/** User and developer messages as prompt blocks; developer text is OMP's, so label it. */
const inputBlocks = (messages: Json[]): PromptBlock[] =>
	messages.flatMap(message =>
		message.role === "user" ? parts(message) : message.role === "developer" ? [{ type: "text" as const, text: `[Note from OMP]\n${plain(message)}` }] : [],
	);

/** Earlier conversation as text, for an ACP session that did not live through it. */
export function handoff(messages: Json[], max = MESSAGE_BYTES): string {
	const clip = (text: string, max: number) => {
		if (bytes(text) <= max) return text;
		const kept = Buffer.from(text).subarray(0, max).toString().replace(/\uFFFD+$/, "");
		return `${kept}\n[… ${text.length - kept.length} characters omitted]`;
	};
	const lastAnswer = lastIndex(messages, ["assistant"]);
	const entries = messages.flatMap((message, index) => {
		if (message.role === "toolResult") {
			// Results nobody has answered yet are what the model needs next.
			const text = clip(plain(message), index > lastAnswer ? max / 5 : max / 50);
			return [`Tool result (${message.toolName}${message.isError ? ", failed" : ""}): ${text}`];
		}
		if (message.role !== "assistant") return [`${message.role === "user" ? "User" : "OMP note"}: ${plain(message)}`];
		return (message.content ?? []).flatMap((part: Json) => {
			if (part.type === "text" && part.text) return [`Assistant: ${part.text}`];
			if (part.type === "toolCall") return [`Assistant called ${part.name}: ${clip(JSON.stringify(part.arguments), max / 100)}`];
			return [];
		});
	});
	// Always keep the opening entry: after a compaction it is the summary.
	const first = clip(entries.shift() ?? "", max / 2);
	let room = max - bytes(first);
	const recent: string[] = [];
	while (entries.length > 0) {
		const entry = clip(entries.at(-1)!, max / 4);
		const size = bytes(entry) + 2; // Entries are joined by a blank line.
		if (size > room) break;
		room -= size;
		recent.unshift(entry);
		entries.pop();
	}
	const omitted = entries.length > 0 ? [`[… ${entries.length} earlier entries omitted]`] : [];
	return ["<conversation_so_far>", first, ...omitted, ...recent, "</conversation_so_far>"].join("\n\n");
}

/** Images the user sent earlier. OMP can also compact history into images, in the first message, so those always go. */
function handoffImages(messages: Json[]): PromptBlock[] {
	const images = messages.map(message => (message.role === "user" ? parts(message).filter(part => part.type === "image") : []));
	return [...(images[0] ?? []), ...images.slice(1).flat().slice(-HANDOFF_IMAGES)];
}

/** Builds one OMP assistant message and its event stream. */
class Writer {
	readonly #stream: any;
	readonly #message: Json;
	#open?: { kind: "text" | "thinking"; group?: string };
	calls = 0;

	constructor(stream: any, model: Json) {
		this.#stream = stream;
		this.#message = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: this.#usage(NO_USAGE),
			stopReason: "stop",
			timestamp: Date.now(),
		};
		this.#push("start");
	}

	#push(type: string, extra: Json = {}): void {
		this.#stream.push({ type, partial: this.#message, ...extra });
	}
	get #index(): number {
		return this.#message.content.length - 1;
	}

	write(kind: "text" | "thinking", text: string, group?: string): void {
		if (this.#open?.kind !== kind || (group !== undefined && this.#open.group !== undefined && this.#open.group !== group)) {
			this.#close();
			this.#open = { kind, group };
			this.#message.content.push({ type: kind, [kind]: "" });
			this.#push(`${kind}_start`, { contentIndex: this.#index });
		}
		this.#open!.group ??= group;
		this.#message.content[this.#index][kind] += text;
		this.#push(`${kind}_delta`, { contentIndex: this.#index, delta: text });
	}

	note(text: string): void {
		const current: string = this.#open?.kind === "thinking" ? this.#message.content[this.#index].thinking : "";
		this.write("thinking", `${current && !current.endsWith("\n") ? "\n" : ""}${text}\n`);
	}

	call(id: string, name: string, args: Json): void {
		this.#close();
		this.calls++;
		const toolCall = { type: "toolCall", id, name, arguments: args };
		this.#message.content.push(toolCall);
		this.#push("toolcall_start", { contentIndex: this.#index });
		this.#push("toolcall_delta", { contentIndex: this.#index, delta: JSON.stringify(args) });
		this.#push("toolcall_end", { contentIndex: this.#index, toolCall });
	}

	/** Last text block, where agy puts notices such as "quota reached". */
	get lastText(): string {
		return this.#message.content.findLast((part: Json) => part.type === "text")?.text ?? "";
	}

	finish(reason: "stop" | "length" | "toolUse", usage: Usage, contextTokens?: number): void {
		this.#close();
		this.#message.usage = this.#usage(usage, contextTokens);
		this.#message.stopReason = reason;
		this.#stream.push({ type: "done", reason, message: this.#message });
	}

	fail(reason: "error" | "aborted", message: string, status?: number, usage = NO_USAGE, contextTokens?: number): void {
		this.#close();
		this.#message.usage = this.#usage(usage, contextTokens);
		Object.assign(this.#message, { stopReason: reason, errorMessage: message, ...(status ? { errorStatus: status } : {}) });
		this.#stream.push({ type: "error", reason, error: this.#message });
	}

	#close(): void {
		if (!this.#open) return;
		const { kind } = this.#open;
		this.#open = undefined;
		this.#push(`${kind}_end`, { contentIndex: this.#index, content: this.#message.content[this.#index][kind] });
	}

	#usage(usage: Usage, contextTokens?: number): Json {
		const { reasoning, ...counts } = usage;
		return {
			...counts,
			totalTokens: counts.input + counts.output + counts.cacheRead + counts.cacheWrite,
			...(contextTokens ? { contextTokens } : {}),
			...(reasoning ? { reasoningTokens: reasoning } : {}),
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, // Covered by the Antigravity plan.
		};
	}
}

/** One user request to agy, possibly spanning several OMP steps. */
class Turn {
	readonly pending = new Map<string, (result: ToolResult) => void>();
	readonly ended = new AbortController();
	readonly seenTools = new Set<string>();
	readonly sentBefore: string[];
	/** Settles with the ACP prompt currently in flight; never rejects. */
	prompt: Promise<void> = Promise.resolve();
	#events: TurnEvent[] = [];
	#wake?: () => void;
	#reported = NO_USAGE;
	#total = NO_USAGE;

	constructor(sentBefore: string[]) {
		this.sentBefore = sentBefore;
	}

	send(client: AcpClient, sessionId: string, blocks: PromptBlock[]): void {
		const prompt: Promise<void> = client.prompt(sessionId, blocks).then(
			result => {
				// A prompt that steering replaced also resolves; only the current one ends the turn.
				if (this.prompt === prompt) this.push({ type: "end", stopReason: result?.stopReason });
			},
			error => {
				if (this.prompt === prompt) this.push({ type: "end", error });
			},
		);
		this.prompt = prompt;
	}

	push(event: TurnEvent): void {
		if (event.type === "abort") this.#events.unshift(event);
		else this.#events.push(event);
		this.#wake?.();
	}

	/** Next event, or `undefined` once `ms` pass without one. */
	async next(ms?: number): Promise<TurnEvent | undefined> {
		if (this.#events.length === 0) {
			await new Promise<void>(resolve => {
				const timer = ms === undefined ? undefined : setTimeout(resolve, ms);
				this.#wake = () => {
					clearTimeout(timer);
					resolve();
				};
			});
			this.#wake = undefined;
		}
		return this.#events.shift();
	}

	/** agy counts usage up over a prompt; OMP wants it per step. */
	count(total: Json): void {
		this.#total = {
			input: total.inputTokens ?? 0,
			output: total.outputTokens ?? 0,
			cacheRead: total.cachedReadTokens ?? 0,
			cacheWrite: total.cachedWriteTokens ?? 0,
			reasoning: total.thoughtTokens ?? 0,
		};
	}
	restartCount(): void {
		this.#total = this.#reported = NO_USAGE;
	}
	takeUsage(): Usage {
		const step = { ...NO_USAGE };
		for (const key of Object.keys(step) as Array<keyof Usage>) step[key] = Math.max(0, this.#total[key] - this.#reported[key]);
		this.#reported = this.#total;
		return step;
	}

	callTool(name: string, args: Json): Promise<ToolResult> {
		return new Promise(resolve => {
			const id = `agy_${randomBytes(8).toString("hex")}`;
			this.pending.set(id, resolve);
			this.push({ type: "call", id, name, args });
		});
	}

	close(reason: string): void {
		this.ended.abort();
		for (const resolve of this.pending.values()) resolve({ content: [{ type: "text", text: reason }], isError: true });
		this.pending.clear();
	}
}

class Conversation {
	/** Path component of this conversation's tool endpoint. */
	readonly key = randomBytes(8).toString("hex");
	readonly id: string;
	/** Side requests (summaries, titles, /btw) get a throwaway ACP session and no permissions. */
	readonly ephemeral: boolean;
	readonly endpoint: ToolEndpoint;
	acpId?: string;
	/** Process the ACP session is loaded in; another (or none) means it must be resumed. */
	client?: AcpClient;
	cwd = "";
	toolsKey = "";
	config: ConfigOption[] = [];
	/** Digests of the user messages agy has seen, in order. */
	sent: string[] = [];
	contextTokens?: number;
	turn?: Turn;
	/** Limits how long a turn waits for OMP to return tool results. */
	parked?: NodeJS.Timeout;
	/** The OMP step being streamed right now. */
	step?: { signal?: AbortSignal; done: Promise<unknown> };
	/** A cancelled prompt that agy may still be winding down. */
	settling?: Promise<void>;

	constructor(id: string, ephemeral: boolean, replyWithinMs: number) {
		this.id = id;
		this.ephemeral = ephemeral;
		this.endpoint = new ToolEndpoint(replyWithinMs);
		this.endpoint.onCall = async (name, args) => {
			if (!this.turn) throw new Error("The OMP turn that could run this tool has ended.");
			return this.turn.callTool(name, args);
		};
	}
}

export class Backend {
	readonly #host: Host;
	readonly #options: BackendOptions;
	readonly #bridge: ToolBridge;
	readonly #conversations = new Map<string, Conversation>();
	readonly #byAcpId = new Map<string, Conversation>();
	#starting?: Promise<AcpClient>;
	#outdated = false;

	constructor(host: Host, options: BackendOptions) {
		this.#host = host;
		this.#options = options;
		this.#bridge = new ToolBridge(options.bridgeName);
	}

	stream(model: Json, context: Json, options: Json = {}): any {
		const stream = this.#host.createStream();
		const writer = new Writer(stream, model);
		void this.#run(writer, model, context, options).catch(error => {
			if (options.signal?.aborted) writer.fail("aborted", "Request was aborted");
			else writer.fail("error", explain(error));
		});
		return stream;
	}

	/** ACP session behind an OMP session, for `/agy status`. */
	acpSessionId(id: string): string | undefined {
		return this.#conversations.get(id)?.acpId;
	}

	/** OMP stopped its agent loop: a parked tool call will never get its result. */
	async endTurn(id: string): Promise<void> {
		const conversation = this.#conversations.get(id);
		if (conversation?.turn) this.#cancel(conversation);
	}

	/** Leave an OMP session. Its ACP session stays on disk and is resumed if the OMP session comes back. */
	async release(id: string): Promise<void> {
		const conversation = this.#conversations.get(id);
		if (!conversation) return;
		this.#conversations.delete(id);
		await this.#dispose(conversation);
	}

	/** Forget the link between an OMP session and its ACP session; the next message starts a new one. */
	async reset(id: string): Promise<void> {
		await this.release(id);
		writeJson(this.#file(id), {});
	}

	/** The last OMP session is gone: drop everything and stop agy. */
	async stop(): Promise<void> {
		for (const conversation of this.#conversations.values()) {
			clearTimeout(conversation.parked);
			if (conversation.turn) this.#cancel(conversation);
		}
		this.#conversations.clear();
		this.#byAcpId.clear();
		await Promise.all([this.#stopProcess(), this.#bridge.stop()]);
	}

	/** The model list changed, which a running agy may not know: replace it once no turn is using it. */
	modelsChanged(): void {
		this.#outdated = this.#starting !== undefined;
	}

	// ---- one OMP step ----

	async #run(writer: Writer, model: Json, context: Json, options: Json): Promise<void> {
		const id: string = options.sessionId || "default";
		const signal: AbortSignal | undefined = options.signal;
		signal?.throwIfAborted();
		const tools: ToolSpec[] = (context.tools ?? []).map((tool: any) => this.#host.toolSpec(tool));
		// OMP runs summaries under the main session id but without its tools.
		let side = id.includes(":side:") || (tools.length === 0 && this.#host.session(id)?.hasTools() !== false);
		const running = this.#conversations.get(id)?.step;
		if (!side && running) {
			// An aborted step is about to end; anything else that overlaps gets its own ACP session.
			if (running.signal?.aborted) await running.done;
			else side = true;
		}

		if (side) {
			const conversation = new Conversation(id, true, 0);
			try {
				await this.#start(conversation, model, context, options, []);
				await this.#pump(conversation, writer, signal);
			} finally {
				await this.#dispose(conversation);
			}
			return;
		}

		let conversation = this.#conversations.get(id);
		if (!conversation) {
			conversation = new Conversation(id, false, this.#options.replyWithinMs ?? 150_000);
			this.#conversations.set(id, conversation);
			const saved = readJson<Json>(this.#file(id));
			if (saved?.acpSessionId) Object.assign(conversation, { acpId: saved.acpSessionId, cwd: saved.cwd, sent: saved.sent ?? [] });
		}
		const step = this.#step(conversation, writer, model, context, options, tools);
		conversation.step = { signal, done: step.catch(() => {}) };
		try {
			await step;
		} finally {
			conversation.step = undefined;
		}
	}

	async #step(conversation: Conversation, writer: Writer, model: Json, context: Json, options: Json, tools: ToolSpec[]): Promise<void> {
		if (conversation.turn && !(await this.#answerTools(conversation, model, context, tools))) this.#cancel(conversation);
		if (!conversation.turn) await this.#start(conversation, model, context, options, tools);
		await this.#pump(conversation, writer, options.signal);
	}

	/** Forward agy's output to OMP until the turn ends or OMP has tools to run. */
	async #pump(conversation: Conversation, writer: Writer, signal?: AbortSignal): Promise<void> {
		const turn = conversation.turn!;
		clearTimeout(conversation.parked);
		const onAbort = () => turn.push({ type: "abort" });
		if (signal?.aborted) onAbort();
		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			for (;;) {
				// Calls made in parallel arrive a few ms apart; collect them into one step.
				const event = await turn.next(writer.calls > 0 ? (this.#options.batchMs ?? 60) : undefined);
				if (!event) {
					// Should OMP never come back with results, do not leave agy polling (and spending quota).
					conversation.parked = setTimeout(() => {
						if (conversation.turn === turn) this.#cancel(conversation);
					}, this.#options.parkedMs ?? 30 * 60_000);
					conversation.parked.unref();
					return writer.finish("toolUse", turn.takeUsage(), conversation.contextTokens);
				}
				switch (event.type) {
					case "text":
					case "thinking":
						writer.write(event.type, event.text, event.group);
						break;
					case "note":
						writer.note(event.text);
						break;
					case "call":
						writer.call(event.id, event.name, event.args);
						break;
					case "abort":
						this.#cancel(conversation);
						return writer.fail("aborted", "Request was aborted", undefined, turn.takeUsage(), conversation.contextTokens);
					case "end":
						return this.#finish(conversation, turn, writer, event);
				}
			}
		} finally {
			signal?.removeEventListener("abort", onAbort);
		}
	}

	#finish(conversation: Conversation, turn: Turn, writer: Writer, end: { stopReason?: string; error?: unknown }): void {
		conversation.turn = undefined;
		turn.close("The Antigravity turn has ended.");
		let failure: string | undefined;
		let status: number | undefined;
		// agy reports quota and service failures as a closing "⚠ ..." line of an otherwise normal answer.
		const notice = /(?:^|\n)\s*⚠\uFE0F?[^\S\n]*([^\n]+?)\s*$/.exec(writer.lastText)?.[1];
		if (end.error) failure = explain(end.error);
		else if (notice && /\bRESOURCE_EXHAUSTED\b|\bcode 429\b|\bquota\b.*\breached\b/i.test(notice)) [failure, status] = [notice, 429];
		else if (notice && writer.lastText.trim().startsWith("⚠") && !writer.lastText.trim().includes("\n")) failure = notice;
		else if (end.stopReason === "refusal") failure = "Antigravity declined to answer this request.";

		const usage = turn.takeUsage();
		if (failure) {
			conversation.sent = turn.sentBefore; // OMP may retry the same message; let it count as new.
			this.#save(conversation);
			return writer.fail("error", failure, status, usage, conversation.contextTokens);
		}
		this.#save(conversation);
		if (end.stopReason === "cancelled") return writer.fail("aborted", "Antigravity cancelled the turn", undefined, usage, conversation.contextTokens);
		const cutOff = end.stopReason === "max_tokens" || end.stopReason === "max_turn_requests";
		writer.finish(cutOff ? "length" : "stop", usage, conversation.contextTokens);
	}

	#cancel(conversation: Conversation): void {
		const turn = conversation.turn!;
		conversation.turn = undefined;
		conversation.settling = turn.prompt;
		conversation.client?.cancel(conversation.acpId!);
		turn.close("The user cancelled this turn.");
		this.#save(conversation);
	}

	/** Hand OMP's tool results to the calls waiting for them. False if this step does not continue the turn. */
	async #answerTools(conversation: Conversation, model: Json, context: Json, tools: ToolSpec[]): Promise<boolean> {
		const turn = conversation.turn!;
		const messages: Json[] = context.messages;
		const tail = messages.slice(lastIndex(messages, ["assistant"]) + 1);
		const results = new Map(tail.filter(message => message.role === "toolResult").map(message => [message.toolCallId, message]));
		if (![...turn.pending.keys()].some(id => results.has(id))) return false;
		if (configOf(conversation, "model")?.currentValue !== model.id) return false;

		const digests = userDigests(messages);
		// OMP compacted during the turn. agy still holds the full history and would keep reporting it, so OMP would
		// compact again at every step: carry on in a new ACP session that starts from the compacted history.
		if (!conversation.sent.every((value, index) => value === digests[index])) return false;

		// New tools become callable now; agy learns their schemas when the next turn reloads the session.
		conversation.endpoint.tools = tools;

		const steering = digests.length > conversation.sent.length;
		if (steering) {
			// ACP has no "add to the running turn", but agy accepts a second prompt while a tool call is open:
			// the first one settles and the new one carries on with the tool's result.
			const users = tail.filter(message => message.role === "user").slice(conversation.sent.length - digests.length);
			conversation.sent = digests;
			const replaced = turn.prompt;
			turn.send(conversation.client!, conversation.acpId!, inputBlocks(users));
			await within(replaced, STEER_SETTLE_MS);
			turn.restartCount();
		}
		const notes = inputBlocks(tail.filter(message => message.role === "developer"));
		const pending = [...turn.pending];
		turn.pending.clear();
		pending.forEach(([id, resolve], index) => {
			const result = results.get(id);
			const content = result ? parts(result) : [{ type: "text" as const, text: "OMP did not run this tool call." }];
			if (index === pending.length - 1) content.push(...notes);
			resolve({ content: content.length > 0 ? content : [{ type: "text", text: "(no output)" }], isError: !result || result.isError === true });
		});
		return true;
	}

	// ---- starting a turn ----

	async #start(conversation: Conversation, model: Json, context: Json, options: Json, tools: ToolSpec[]): Promise<void> {
		const { signal } = options;
		const messages: Json[] = context.messages;
		const cwd: string = options.cwd || process.cwd();
		const digests = userDigests(messages);
		if (this.#outdated && ![...this.#conversations.values()].some(other => other !== conversation && (other.turn || other.step))) {
			this.#outdated = false;
			await this.#stopProcess();
		}
		const client = await this.#client();
		signal?.throwIfAborted();
		if (conversation.settling && !(await within(conversation.settling, SETTLE_MS))) conversation.acpId = undefined;
		conversation.settling = undefined;

		// agy can carry on only if its history is a prefix of OMP's and everything new comes after OMP's last
		// answer. A branch, a compaction or turns taken by another model all break that.
		const { sent } = conversation;
		const users = messages.filter(message => message.role === "user");
		const lastSent = messages.indexOf(users[sent.length - 1]!);
		// A failed answer is no answer: its question is sent again together with the next message.
		const answered = messages.findLastIndex(message => message.role === "toolResult" || (message.role === "assistant" && message.stopReason !== "error"));
		// New input can also be OMP's alone, such as the report of a background job.
		const added = inputBlocks(messages.slice(Math.max(answered, lastSent) + 1));
		let continues =
			conversation.acpId !== undefined &&
			conversation.cwd === cwd &&
			added.length > 0 &&
			(users.length === sent.length || messages.indexOf(users[sent.length]!) > answered) &&
			sent.every((value, index) => value === digests[index]);

		const toolsKey = digest(tools);
		conversation.endpoint.tools = tools;
		if (continues && (conversation.client !== client || conversation.toolsKey !== toolsKey)) {
			continues = await this.#restore(conversation, client, tools);
		}
		let blocks: PromptBlock[];
		if (continues) {
			blocks = added;
		} else {
			await this.#create(conversation, client, cwd, tools);
			const prior = messages.slice(0, answered + 1);
			blocks = inputBlocks(messages.slice(answered + 1));
			if (prior.length > 0) {
				if (blocks.length === 0) blocks.push({ type: "text", text: "Continue from where the conversation above stops." });
				const used = blocks.reduce((sum, block) => sum + (block.type === "text" ? bytes(block.text) : 0), 0);
				blocks.unshift({ type: "text", text: handoff(prior, Math.max(HANDOFF_MIN_BYTES, MESSAGE_BYTES - used)) }, ...handoffImages(prior));
			}
			// Side requests are defined by their instructions; a main conversation keeps agy's own.
			const instructions = conversation.ephemeral ? (context.systemPrompt ?? []).join("\n\n") : "";
			if (instructions) blocks.unshift({ type: "text", text: `<instructions>\n${instructions}\n</instructions>` });
		}
		conversation.toolsKey = toolsKey;
		await this.#configure(conversation, client, model.id, options.reasoning);
		signal?.throwIfAborted();

		conversation.turn = new Turn(continues ? sent : []);
		conversation.sent = digests;
		conversation.turn.send(client, conversation.acpId!, blocks);
		this.#save(conversation);
	}

	async #sessionParams(conversation: Conversation, tools: ToolSpec[]): Promise<Json> {
		if (tools.length === 0) return { cwd: conversation.cwd, mcpServers: [] };
		const { bridgeName } = this.#options;
		return {
			cwd: conversation.cwd,
			mcpServers: [await this.#bridge.expose(conversation.key, conversation.endpoint)],
			_meta: {
				antigravity: {
					systemPrompt: {
						append: [
							"You are running inside Oh My Pi (OMP), the user's coding agent.",
							`OMP's tools are on the MCP server "${bridgeName}": ${tools.map(tool => tool.name).join(", ")}.`,
							`Use them through call_mcp_tool with ServerName "${bridgeName}" instead of your built-in file, search and shell tools: OMP shows them to the user and applies the user's permission rules. Built-in tools may be refused.`,
							`If an OMP tool answers that it is still running, call ${AWAIT_TOOL} on the same server.`,
						].join("\n"),
					},
				},
			},
		};
	}

	async #create(conversation: Conversation, client: AcpClient, cwd: string, tools: ToolSpec[]): Promise<void> {
		await this.#unload(conversation);
		conversation.cwd = cwd;
		conversation.sent = [];
		conversation.contextTokens = undefined;
		const info: SessionInfo = await client.request("session/new", await this.#sessionParams(conversation, tools));
		this.#loaded(conversation, client, info.sessionId!, info);
	}

	/** Reopen the conversation's ACP session, after a restart or because its tools changed. */
	async #restore(conversation: Conversation, client: AcpClient, tools: ToolSpec[]): Promise<boolean> {
		const acpId = conversation.acpId!;
		await this.#unload(conversation);
		const { sessionCapabilities, loadSession } = client.capabilities;
		const method = sessionCapabilities?.resume ? "session/resume" : loadSession ? "session/load" : undefined;
		if (!method) return false;
		try {
			// Updates replayed by session/load arrive before the session is routed, so they are dropped.
			const info: SessionInfo = await client.request(method, { sessionId: acpId, ...(await this.#sessionParams(conversation, tools)) });
			this.#loaded(conversation, client, acpId, info ?? {});
			return true;
		} catch (error) {
			if (error instanceof RpcError) return false; // Deleted or unreadable: start over with a handoff.
			throw error;
		}
	}

	#loaded(conversation: Conversation, client: AcpClient, acpId: string, info: SessionInfo): void {
		conversation.acpId = acpId;
		conversation.client = client;
		conversation.config = info.configOptions ?? [];
		this.#byAcpId.set(acpId, conversation);
	}

	async #unload(conversation: Conversation): Promise<void> {
		if (conversation.acpId === undefined) return;
		this.#byAcpId.delete(conversation.acpId);
		if (conversation.client?.alive) await conversation.client.closeSession(conversation.acpId);
		conversation.client = undefined;
	}

	async #configure(conversation: Conversation, client: AcpClient, model: string, reasoning?: string): Promise<void> {
		const set = async (configId: string, value: string) => {
			const info: SessionInfo = await client.request("session/set_config_option", { sessionId: conversation.acpId, configId, value });
			if (info?.configOptions) conversation.config = info.configOptions;
		};
		const models = configOf(conversation, "model");
		if (models?.options && !models.options.some(entry => entry.value === model)) {
			throw new Error(`Antigravity no longer offers ${model}. Refresh the list with F5 in the model picker or /agy refresh, then pick another model.`);
		}
		if (models?.currentValue !== model) await set("model", model);

		const levels = configOf(conversation, "thought_level");
		const offered = levels?.options?.map(entry => entry.value) ?? [];
		if (offered.length === 0) return;
		// agy cannot switch thinking off, so no level means its lowest one.
		const order = ["minimal", "low", "medium", "high", "xhigh", "max"];
		const wanted = order.indexOf(reasoning ?? "");
		const level = offered.findLast(value => order.indexOf(value) <= wanted) ?? offered[0]!;
		if (level !== levels!.currentValue) await set("thought_level", level);
	}

	// ---- the agy process ----

	async #stopProcess(): Promise<void> {
		const starting = this.#starting;
		this.#starting = undefined;
		await starting?.then(client => client.stop(), () => {});
	}

	#client(): Promise<AcpClient> {
		if (this.#starting) return this.#starting;
		const starting = this.#launch(() => {
			if (this.#starting === starting) this.#starting = undefined;
		});
		this.#starting = starting;
		return starting;
	}

	/** `onGone` runs when the process fails to start or exits, so the next request starts a new one. */
	async #launch(onGone: () => void): Promise<AcpClient> {
		await Promise.resolve(); // Let the caller store the promise before anything can fail.
		try {
			mkdirSync(this.#options.stateDir, { recursive: true });
			const client = await AcpClient.start(this.#options.findBinary(), this.#options.stateDir);
			client.onUpdate = (acpId, update) => this.#onUpdate(acpId, update);
			client.onPermission = params => this.#onPermission(params);
			client.onExit = onGone;
			return client;
		} catch (error) {
			onGone();
			throw error;
		}
	}

	#onUpdate(acpId: string, update: Json): void {
		const conversation = this.#byAcpId.get(acpId);
		if (!conversation) return;
		if (update.sessionUpdate === "config_option_update" && update.configOptions) conversation.config = update.configOptions;
		const { turn } = conversation;
		if (!turn) return;
		switch (update.sessionUpdate) {
			case "agent_message_chunk":
			case "agent_thought_chunk":
				if (update.content?.text) {
					const type = update.sessionUpdate === "agent_message_chunk" ? "text" : "thinking";
					turn.push({ type, text: update.content.text, group: update.messageId });
				}
				break;
			case "usage_update":
				if (update.used > 0) conversation.contextTokens = update.used;
				if (update._meta?.antigravity?.turnUsage) turn.count(update._meta.antigravity.turnUsage);
				break;
			case "tool_call":
			case "tool_call_update": {
				// Calls to OMP's tools show up as real OMP tool calls; show only what agy does by itself.
				if (isBridgeCall(update, this.#options.bridgeName) || this.#isSchemaRead(update)) break;
				const label = `${update.name ?? "tool"}: ${update.title ?? ""}`;
				if (!turn.seenTools.has(update.toolCallId)) {
					turn.seenTools.add(update.toolCallId);
					turn.push({ type: "note", text: `▸ ${label}` });
				}
				if (update.status === "failed") turn.push({ type: "note", text: `✗ ${label} (failed)` });
				break;
			}
			case "plan": {
				const steps = (update.entries ?? []).map((entry: Json) => `${entry.status === "completed" ? "[x]" : "[ ]"} ${entry.content}`);
				if (steps.length > 0) turn.push({ type: "note", text: steps.join("\n") });
				break;
			}
		}
	}

	/** agy looks up an MCP tool's schema by reading the copy it keeps in its own data folder. */
	#isSchemaRead(update: Json): boolean {
		const path = String((update.rawInput ?? update.args)?.Path ?? "").replaceAll("\\", "/");
		return update.kind === "read" && path.includes(`/antigravity-cli/mcp/${this.#options.bridgeName}/`);
	}

	async #onPermission(params: Json): Promise<Json> {
		const choose = (kind: string) => {
			const optionId = params.options?.find((option: Json) => option.kind === kind)?.optionId;
			return { outcome: optionId === undefined ? { outcome: "cancelled" } : { outcome: "selected", optionId } };
		};
		const conversation = this.#byAcpId.get(params.sessionId);
		const turn = conversation?.turn;
		if (!turn || conversation.ephemeral) return choose("reject_once");
		const session = this.#host.session(conversation.id);
		const call: Json = params.toolCall ?? {};
		const verdict = judge(call, {
			rules: this.#host.rules(),
			activeTools: new Set(conversation.endpoint.tools.map(tool => tool.name)),
			planMode: session?.planMode() ?? true, // Unknown session: assume the stricter case.
			bridgeName: this.#options.bridgeName,
		});
		const allowed = verdict === "allow" || (verdict === "ask" && ((await session?.ask(describe(call), turn.ended.signal)) ?? false));
		if (turn.ended.signal.aborted) return { outcome: { outcome: "cancelled" } };
		return choose(allowed ? "allow_once" : "reject_once");
	}

	// ---- state ----

	async #dispose(conversation: Conversation): Promise<void> {
		if (conversation.turn) this.#cancel(conversation);
		await this.#unload(conversation);
		this.#bridge.remove(conversation.key);
	}

	#file(id: string): string {
		return join(this.#options.stateDir, "sessions", `${/^[\w-]{1,80}$/.test(id) ? id : digest(id)}.json`);
	}

	#save(conversation: Conversation): void {
		if (conversation.ephemeral) return;
		const { acpId, cwd, sent } = conversation;
		writeJson(this.#file(conversation.id), { acpSessionId: acpId, cwd, sent });
	}
}

const configOf = (conversation: Conversation, id: string) => conversation.config.find(entry => entry.id === id);
const userDigests = (messages: Json[]) => messages.filter(message => message.role === "user").map(message => digest(parts(message)));

function explain(error: unknown): string {
	const message = errorText(error);
	return /\b(auth|authenticat\w*|unauthenticated|sign(ed)? ?in|log ?in|credentials?)\b/i.test(message)
		? `${message}\nRun \`agy\` in a terminal and sign in there; OMP uses that login.`
		: message;
}
