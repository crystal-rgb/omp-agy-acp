/**
 * Client for one `agy acp --stdio` process: newline-delimited JSON-RPC 2.0 plus the ACP calls we use.
 * Adapted from pi-antigravity (MIT, Rahul Arya). AGY owns its own login; nothing here touches credentials.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";

export type Json = Record<string, any>;
export const isRecord = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
export const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export type PromptBlock = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
export type ConfigOption = { id: string; currentValue?: string; options?: Array<{ value: string; name?: string }> };
export type SessionInfo = { sessionId?: string; configOptions?: ConfigOption[]; _meta?: Json };
export type McpServer = { type: "http"; name: string; url: string; headers: Array<{ name: string; value: string }> };

const CONTROL_TIMEOUT_MS = 20_000;

/** An error the agent itself returned, as opposed to a transport failure or a timeout. */
export class RpcError extends Error {
	readonly code: number;
	constructor(code: number, message: string) {
		super(message);
		this.code = code;
	}
}

type Pending = { resolve(v: any): void; reject(e: Error): void; timer?: NodeJS.Timeout };

/** Command line for an agy binary; a `.js`/`.mjs` path (the simulated server) runs through Node. */
export function agyCommand(binary: string, args: string[]): [string, string[]] {
	return /\.[cm]?js$/i.test(binary) ? ["node", [binary, ...args]] : [binary, args];
}

export class AcpClient {
	agentInfo: Json = {};
	capabilities: Json = {};
	onUpdate: (sessionId: string, update: Json) => void = () => {};
	onPermission: (params: Json) => Promise<Json> = async () => ({ outcome: { outcome: "cancelled" } });
	onExit: (error: Error) => void = () => {};

	#child: ChildProcess;
	#pending = new Map<number, Pending>();
	#nextId = 1;
	#buffer = "";
	#stderr: string[] = [];
	#dead?: Error;

	private constructor(child: ChildProcess) {
		this.#child = child;
		child.stdout!.setEncoding("utf8").on("data", (chunk: string) => this.#read(chunk));
		child.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
			this.#stderr.push(...chunk.split(/\r?\n/).filter(line => line.trim()));
			this.#stderr.splice(0, this.#stderr.length - 20);
		});
		child.stdin!.on("error", () => {});
		child.once("error", err => this.#fail(new Error(`Could not start Antigravity CLI: ${err.message}`)));
		// Give stdout a moment to drain, but do not wait for "close": a grandchild may hold the pipe open.
		child.once("exit", (code, signal) => {
			setTimeout(() => {
				const tail = redact(this.#stderr.slice(-3).join(" | "));
				this.#fail(new Error(`Antigravity CLI exited (${signal ?? `code ${code}`})${tail ? `: ${tail}` : ""}`));
			}, 50);
		});
	}

	static async start(binary: string, cwd: string): Promise<AcpClient> {
		const [command, args] = agyCommand(binary, ["acp", "--stdio"]);
		const client = new AcpClient(spawn(command, args, { cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }));
		try {
			const init = await client.request("initialize", {
				protocolVersion: 1,
				clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
				clientInfo: { name: "omp-agy-acp", version: "0.1.0" },
			});
			client.agentInfo = init?.agentInfo ?? {};
			client.capabilities = init?.agentCapabilities ?? {};
			return client;
		} catch (error) {
			await client.stop();
			throw error;
		}
	}

	get alive(): boolean {
		return !this.#dead;
	}

	/** `timeoutMs: 0` waits for as long as the process lives (prompts). */
	request(method: string, params: Json, timeoutMs = CONTROL_TIMEOUT_MS): Promise<any> {
		if (this.#dead) return Promise.reject(this.#dead);
		const id = this.#nextId++;
		return new Promise((resolve, reject) => {
			const entry: Pending = { resolve, reject };
			if (timeoutMs > 0) {
				entry.timer = setTimeout(() => {
					this.#pending.delete(id);
					reject(new Error(`Antigravity did not answer ${method} within ${timeoutMs / 1000}s`));
				}, timeoutMs);
			}
			this.#pending.set(id, entry);
			this.#write({ id, method, params });
		});
	}

	prompt(sessionId: string, prompt: PromptBlock[]): Promise<{ stopReason?: string; usage?: Json }> {
		return this.request("session/prompt", { sessionId, prompt }, 0);
	}

	cancel(sessionId: string): void {
		this.#write({ method: "session/cancel", params: { sessionId } });
	}

	async closeSession(sessionId: string): Promise<void> {
		await this.request("session/close", { sessionId }, 3_000).catch(() => {});
	}

	/** Closing stdin lets agy shut its own children down; kill only if it does not leave in time. */
	async stop(graceMs = 1_200): Promise<void> {
		const child = this.#child;
		this.#fail(new Error("Antigravity CLI was stopped"));
		if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
		const exited = once(child, "exit");
		child.stdin!.end();
		const timer = setTimeout(() => child.kill(), graceMs);
		await exited;
		clearTimeout(timer);
	}

	#write(message: Json): void {
		if (!this.#dead) this.#child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
	}

	#fail(error: Error): void {
		if (this.#dead) return;
		this.#dead = error;
		for (const entry of this.#pending.values()) {
			clearTimeout(entry.timer);
			entry.reject(error);
		}
		this.#pending.clear();
		this.onExit(error);
	}

	#read(chunk: string): void {
		const lines = (this.#buffer + chunk).split("\n");
		this.#buffer = lines.pop()!;
		for (const line of lines) {
			let message: unknown;
			try {
				message = JSON.parse(line);
			} catch {
				continue; // Not protocol traffic.
			}
			if (isRecord(message)) this.#dispatch(message);
		}
	}

	#dispatch(message: Json): void {
		if (typeof message.method === "string") {
			if (message.id !== undefined) void this.#answer(message);
			else if (message.method === "session/update" && isRecord(message.params?.update)) {
				this.onUpdate(String(message.params.sessionId), message.params.update);
			}
			return;
		}
		const entry = this.#pending.get(message.id);
		if (!entry) return;
		this.#pending.delete(message.id);
		clearTimeout(entry.timer);
		if (isRecord(message.error)) {
			entry.reject(new RpcError(Number(message.error.code) || -32603, String(message.error.message ?? "ACP error")));
		} else entry.resolve(message.result);
	}

	async #answer({ id, method, params }: Json): Promise<void> {
		if (method !== "session/request_permission") {
			this.#write({ id, error: { code: -32601, message: `Method not supported: ${method}` } });
			return;
		}
		// Any failure while deciding is a refusal.
		const result = await this.onPermission(isRecord(params) ? params : {}).catch(() => ({ outcome: { outcome: "cancelled" } }));
		this.#write({ id, result });
	}
}

/** agy's stderr reaches the user in error messages, so mask anything token-shaped. */
function redact(text: string): string {
	return text
		.replace(/\b(ya29\.|1\/\/|AIza)[\w./-]+/g, "[redacted]")
		.replace(/\b(bearer|token|secret|key)(["'\s:=]+)[\w./+-]{12,}/gi, "$1$2[redacted]");
}
