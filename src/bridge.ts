/**
 * Loopback MCP server through which agy calls OMP's tools. A call stays open while OMP's own agent
 * loop runs the tool, so OMP's approvals, hooks and rendering all apply.
 * Adapted from pi-antigravity (MIT, Rahul Arya).
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { errorText, isRecord, type Json, type McpServer } from "./acp.ts";

export type ToolSpec = { name: string; description: string; inputSchema: Json };
export type ToolResult = {
	content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
	isError?: boolean;
};
export type ToolHandler = (name: string, args: Json) => Promise<ToolResult>;

export const AWAIT_TOOL = "omp_await_result";
const MAX_BODY_BYTES = 32 * 1024 * 1024;

const text = (message: string, isError = false): ToolResult => ({ content: [{ type: "text", text: message }], isError });

/** One conversation's tools. Lives until the conversation is dropped. */
export class ToolEndpoint {
	tools: ToolSpec[] = [];
	onCall: ToolHandler = async () => text("OMP is not accepting tool calls right now.", true);
	#slow = new Map<string, Promise<ToolResult>>();
	#nextSlow = 1;
	#replyWithinMs: number;

	constructor(replyWithinMs: number) {
		this.#replyWithinMs = replyWithinMs;
	}

	list(): ToolSpec[] {
		return [
			...this.tools,
			{
				name: AWAIT_TOOL,
				description: "Wait for an OMP tool call that answered that it is still running, and return its result.",
				inputSchema: { type: "object", properties: { call_id: { type: "string" } }, required: ["call_id"] },
			},
		];
	}

	async call(name: string, args: Json): Promise<ToolResult> {
		if (name === AWAIT_TOOL) {
			const id = String(args.call_id);
			const running = this.#slow.get(id);
			return running ? this.#reply(id, running) : text(`No running OMP tool call has the id ${id}.`, true);
		}
		if (!this.tools.some(tool => tool.name === name)) return text(`OMP has no active tool named ${name}.`, true);
		return this.#reply(undefined, this.onCall(name, args).catch(error => text(errorText(error), true)));
	}

	/** agy gives up on an MCP call after about three minutes; answer before that and let it wait again. */
	async #reply(id: string | undefined, running: Promise<ToolResult>): Promise<ToolResult> {
		let timer: NodeJS.Timeout | undefined;
		const late = new Promise<undefined>(resolve => {
			timer = setTimeout(resolve, this.#replyWithinMs, undefined);
		});
		const result = await Promise.race([running, late]);
		clearTimeout(timer);
		if (result) {
			if (id) this.#slow.delete(id);
			return result;
		}
		const callId = id ?? `call-${this.#nextSlow++}`;
		this.#slow.set(callId, running);
		return text(`This OMP tool call is still running. Call ${AWAIT_TOOL} with call_id "${callId}" to get its result. Do not start it again.`);
	}
}

export class ToolBridge {
	readonly #name: string;
	readonly #token = randomBytes(24).toString("hex");
	readonly #endpoints = new Map<string, ToolEndpoint>();
	#server?: Promise<Server>;

	/** `name` is the MCP server name agy sees; permission checks rely on it being ours alone. */
	constructor(name: string) {
		this.#name = name;
	}

	async expose(id: string, endpoint: ToolEndpoint): Promise<McpServer> {
		this.#endpoints.set(id, endpoint);
		this.#server ??= new Promise((resolve, reject) => {
			const server = createServer((req, res) => void this.#handle(req, res).catch(() => res.destroy()));
			server.requestTimeout = 0;
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => resolve(server));
		});
		const { port } = (await this.#server).address() as AddressInfo;
		return {
			type: "http",
			name: this.#name,
			url: `http://127.0.0.1:${port}/mcp/${id}`,
			headers: [{ name: "Authorization", value: `Bearer ${this.#token}` }],
		};
	}

	remove(id: string): void {
		this.#endpoints.delete(id);
	}

	async stop(): Promise<void> {
		const starting = this.#server;
		this.#server = undefined;
		this.#endpoints.clear();
		const server = await starting?.catch(() => undefined);
		server?.close();
		server?.closeAllConnections();
	}

	async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const given = Buffer.from(req.headers.authorization ?? "");
		const wanted = Buffer.from(`Bearer ${this.#token}`);
		if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) return void res.writeHead(401).end();
		const endpoint = this.#endpoints.get((req.url ?? "").split("/").pop() ?? "");
		if (!endpoint) return void res.writeHead(404).end();
		if (req.method === "DELETE") return void res.writeHead(200).end();
		if (req.method !== "POST") return void res.writeHead(405).end();

		const chunks: Buffer[] = [];
		let bytes = 0;
		for await (const chunk of req) {
			bytes += chunk.length;
			if (bytes > MAX_BODY_BYTES) return void res.writeHead(413, { connection: "close" }).end();
			chunks.push(chunk);
		}
		let message: unknown;
		try {
			message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		} catch {
			message = undefined;
		}
		const send = (id: unknown, body: Json) => {
			if (res.destroyed) return;
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ jsonrpc: "2.0", id, ...body }));
		};
		if (!isRecord(message)) return send(null, { error: { code: -32700, message: "Parse error" } });
		if (message.id === undefined) return void res.writeHead(202).end();

		const params: Json = isRecord(message.params) ? message.params : {};
		switch (message.method) {
			case "initialize":
				return send(message.id, {
					result: {
						protocolVersion: params.protocolVersion ?? "2025-06-18",
						capabilities: { tools: {} },
						serverInfo: { name: "omp-tools", version: "0.1.0" },
					},
				});
			case "ping":
				return send(message.id, { result: {} });
			case "tools/list":
				return send(message.id, { result: { tools: endpoint.list() } });
			case "tools/call":
				return send(message.id, {
					result: await endpoint.call(String(params.name), isRecord(params.arguments) ? params.arguments : {}),
				});
			default:
				// Includes agy's server/discover probe, after which it falls back to initialize.
				return send(message.id, { error: { code: -32601, message: `Unsupported method: ${message.method}` } });
		}
	}
}
