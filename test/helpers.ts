import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { afterEach } from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Json } from "../src/acp.ts";
import type { Rules } from "../src/permissions.ts";
import { Backend, type BackendOptions } from "../src/session.ts";

export const FAKE = fileURLToPath(new URL("./fake-agy.mjs", import.meta.url));
export const BRIDGE = "omp-0a1b2c3d";
export const MODEL = { id: "gemini-4-neon", api: "omp-agy-acp", provider: "agy-acp" };
export const LOOKUP = { name: "lookup", description: "Look up", parameters: { type: "object", properties: { key: { type: "string" } } } };
export const YOLO: Rules = { mode: "yolo", policies: {}, restrictedFolders: false, bashPatterns: false };

/** Runs after every test, passed or not, so a failure cannot leave processes behind. */
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** Same contract as OMP's AssistantMessageEventStream: async-iterable, ends at done/error. */
class EventStream {
	events: Json[] = [];
	#wake = () => {};
	push(event: Json) {
		this.events.push(structuredClone(event));
		this.#wake();
	}
	async *[Symbol.asyncIterator]() {
		for (let i = 0; ; i++) {
			while (i >= this.events.length) await new Promise<void>(resolve => (this.#wake = resolve));
			yield this.events[i]!;
			if (["done", "error"].includes(this.events[i]!.type)) return;
		}
	}
}

export const user = (content: string | Json[]) => ({ role: "user", content });
export const result = (call: Json, text: string, extra: Json = {}) => ({
	role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text }], isError: false, ...extra,
});
export const text = (message: Json) => message.content.filter((part: Json) => part.type === "text").map((part: Json) => part.text).join("");
export const calls = (message: Json) => message.content.filter((part: Json) => part.type === "toolCall");
export const thinking = (message: Json) => message.content.filter((part: Json) => part.type === "thinking").map((part: Json) => part.thinking).join("");

/** A scratch directory for the simulated agy, plus its log. */
export function sandbox(scenario = "") {
	const dir = mkdtempSync(join(tmpdir(), "omp-agy-"));
	process.env.FAKE_AGY_DIR = join(dir, "agy");
	const setScenario = (name: string) => writeFileSync(join(dir, "agy", "scenario"), name);
	const { mkdirSync } = process.getBuiltinModule("node:fs");
	mkdirSync(join(dir, "agy"));
	setScenario(scenario);
	return {
		dir,
		stateDir: join(dir, "state"),
		setScenario,
		log: (): Json[] => readFileSync(join(dir, "agy", "log.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line)),
		cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }),
	};
}

export function harness(options: Partial<BackendOptions> = {}) {
	const box = sandbox();
	const state = { rules: YOLO as Rules | undefined, planMode: false, tools: [LOOKUP] as Json[], answer: false, questions: [] as string[] };
	const create = () =>
		new Backend(
			{
				createStream: () => new EventStream(),
				toolSpec: tool => ({ name: tool.name, description: tool.description ?? "", inputSchema: tool.parameters ?? { type: "object" } }),
				rules: () => state.rules,
				session: () => ({
					hasTools: () => state.tools.length > 0,
					planMode: () => state.planMode,
					ask: async question => {
						state.questions.push(question);
						return state.answer;
					},
				}),
			},
			{ stateDir: box.stateDir, findBinary: () => FAKE, bridgeName: BRIDGE, ...options },
		);
	let backend = create();
	const messages: Json[] = [];
	const done = async () => {
		await backend.stop();
		box.cleanup();
	};
	cleanups.push(done);

	/** One OMP step. Appends the assistant message to `messages`, as OMP does. */
	async function step(extra: Json = {}, override: Json = {}) {
		const stream = backend.stream(
			override.model ?? MODEL,
			{ messages: override.messages ?? messages, tools: override.tools ?? state.tools, systemPrompt: override.systemPrompt },
			{ sessionId: "main", cwd: box.dir, reasoning: "low", ...extra },
		);
		const events: Json[] = [];
		for await (const event of stream) {
			events.push(event);
			override.onEvent?.(event);
		}
		const last = events.at(-1)!;
		const message = last.message ?? last.error;
		if (!override.messages) messages.push(message);
		return { events, last, message };
	}
	return {
		...box,
		state,
		messages,
		step,
		get backend() {
			return backend;
		},
		say: (content: string, extra?: Json, override?: Json) => {
			messages.push(user(content));
			return step(extra, override);
		},
		/** A new OMP process over the same agent directory. */
		async restart() {
			await backend.stop();
			backend = create();
		},
		done,
	};
}

export async function until(check: () => unknown, ms = 5_000) {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) throw new Error(`Timed out waiting for ${check}`);
		await new Promise(resolve => setTimeout(resolve, 15));
	}
}
