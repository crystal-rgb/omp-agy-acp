/**
 * Simulated `agy`: same command line, wire shapes and quirks as agy 1.6.2, no network, no quota.
 * The last text block of a prompt selects what it does. State lives in FAKE_AGY_DIR so sessions survive restarts.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const dir = process.env.FAKE_AGY_DIR;
mkdirSync(dir, { recursive: true });
const log = entry => appendFileSync(join(dir, "log.jsonl"), `${JSON.stringify(entry)}\n`);
const scenario = existsSync(join(dir, "scenario")) ? readFileSync(join(dir, "scenario"), "utf8").trim() : "";
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const MODELS = [
	{ id: "gemini-4-neon", name: "Gemini 4 Neon", levels: ["low", "medium", "high", "xhigh"], level: "high", size: 1048576 },
	{ id: "claude-opus-5-5", name: "Claude Opus 5.5", levels: ["low", "medium", "high"], level: "medium", size: 1000000 },
	{ id: "gemini-pro-orchestrator", name: "Gemini Pro Orchestrator", levels: [], size: 1048576 },
	...(scenario === "new-model" ? [{ id: "gemini-5", name: "Gemini 5", levels: ["low", "high"], level: "low", size: 2097152 }] : []),
];

log({ start: process.argv.slice(2), pid: process.pid });
if (process.argv[2] === "models") {
	process.stderr.write("Fetching available models...\n");
	if (scenario === "no-models-command" || scenario === "signed-out") {
		process.stderr.write("error\n");
		process.exit(1);
	}
	for (const model of MODELS) for (const level of model.levels.length ? model.levels : [""]) console.log(`${model.id}${level && `-${level}`}\t${model.name}${level && ` (${level})`}`);
	process.exit(0);
}
if (scenario === "crash-on-start") {
	console.error("fatal: ya29.SECRETSECRETSECRET rejected");
	process.exit(3);
}

const send = message => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const waiting = new Map();
let nextId = 1;
const ask = (method, params) => new Promise(resolve => {
	const id = `srv-${nextId++}`;
	waiting.set(id, resolve);
	send({ id, method, params });
});

const sessions = new Map();
const file = id => join(dir, `session-${id}.json`);
const options = session => {
	const model = MODELS.find(entry => entry.id === session.model);
	return [
		{ id: "model", type: "select", currentValue: session.model, options: MODELS.map(entry => ({ value: entry.id, name: entry.name })) },
		...(model.levels.length ? [{ id: "thought_level", type: "select", currentValue: session.level, options: model.levels.map(value => ({ value, name: value })) }] : []),
		{ id: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] },
	];
};
const update = (session, body) => send({ method: "session/update", params: { sessionId: session.id, update: body } });

async function mcp(session, body) {
	const server = session.mcp[0];
	const response = await fetch(server.url, {
		method: "POST",
		signal: session.abort?.signal,
		headers: { "content-type": "application/json", ...Object.fromEntries(server.headers.map(header => [header.name, header.value])) },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }),
	});
	return response.json();
}

async function open(params, saved) {
	const session = {
		id: saved?.id ?? `acp-${process.pid}-${nextId++}`, model: MODELS[0].id, level: MODELS[0].level, history: [], ...saved,
		mcp: params.mcpServers, cwd: params.cwd, append: params._meta?.antigravity?.systemPrompt?.append, size: undefined, tools: [],
	};
	sessions.set(session.id, session);
	if (session.mcp.length) {
		await mcp(session, { method: "server/discover" });
		await mcp(session, { method: "initialize", params: { protocolVersion: "2025-11-25" } });
		session.tools = (await mcp(session, { method: "tools/list" })).result.tools;
	}
	log({ open: session.id, resumed: !!saved, cwd: session.cwd, tools: session.tools.map(tool => tool.name), append: session.append, mcp: session.mcp.map(server => server.url) });
	sizeSoon(session);
	return session;
}
function sizeSoon(session) {
	const { size } = MODELS.find(entry => entry.id === session.model);
	if (session.size === size) return;
	session.size = size;
	setTimeout(() => update(session, { sessionUpdate: "usage_update", used: 0, size }), 40);
}

const say = (session, text, messageId = "step-1") => update(session, { sessionUpdate: "agent_message_chunk", content: { type: "text", text }, messageId });
const think = (session, text) => update(session, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text }, messageId: "step-0" });
function usage(session, used, turnUsage) {
	session.turnUsage = turnUsage;
	update(session, { sessionUpdate: "usage_update", used, size: session.size, _meta: { antigravity: { turnUsage } } });
}

/** One built-in or MCP tool call, with agy's permission round trip. */
async function tool(session, call, run) {
	const body = { toolCallId: `call_${nextId++}`, args: call.rawInput, ...call };
	update(session, { sessionUpdate: "tool_call", status: "in_progress", ...body });
	const { outcome } = await ask("session/request_permission", {
		sessionId: session.id,
		toolCall: { ...body, status: "pending" },
		options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }],
	});
	log({ permission: call.title, outcome });
	const ok = outcome.optionId === "allow";
	const output = ok ? await run() : "User denied permission.";
	update(session, { sessionUpdate: "tool_call_update", status: ok ? "completed" : "failed", ...body, rawOutput: output });
	return output;
}
const omp = (session, name, args) =>
	tool(session, { name: "call_mcp_tool", kind: "execute", title: `MCP Tool ${name}`, rawInput: { Arguments: args, ServerName: session.mcp[0].name, ToolName: name } }, async () => {
		const { result } = await mcp(session, { method: "tools/call", params: { name, arguments: args } });
		log({ toolResult: result });
		return result.content.map(part => part.text ?? `[${part.type}]`).join("\n");
	});

async function act(session, text, blocks) {
	const has = word => text.includes(word);
	if (has("SLOW")) {
		for (let i = 0; i < 200; i++) {
			say(session, `tick${i} `);
			await sleep(20);
			if (session.cancelled) return "cancelled";
		}
	}
	if (has("CRASH")) { say(session, "partial"); console.error("panic: boom"); process.exit(7); }
	if (has("RPCERROR")) throw new Error("backend unavailable");
	if (has("AUTHERROR")) throw new Error("Authentication required");
	if (has("QUOTA")) { say(session, "Working on it.\n\n⚠ Individual quota reached. Resets in 3h (RESOURCE_EXHAUSTED)"); return "end_turn"; }
	if (has("MAXTOKENS")) { say(session, "cut"); return "max_tokens"; }
	const direct = /CALL (\w+) (\{.*\})/.exec(text);
	if (direct) {
		say(session, `tool said ${await omp(session, direct[1], JSON.parse(direct[2]))}`);
		return "end_turn";
	}
	if (has("PARALLEL")) {
		const both = await Promise.all([omp(session, "lookup", { key: "a" }), omp(session, "lookup", { key: "b" })]);
		say(session, `got ${both.join(" and ")}`);
		return "end_turn";
	}
	if (has("LOOKUP")) {
		think(session, "need a lookup");
		usage(session, 5000, { inputTokens: 4000, outputTokens: 100, cachedReadTokens: 900, cachedWriteTokens: 0, thoughtTokens: 40 });
		let answer = await omp(session, "lookup", { key: "ключ 🔑" });
		for (let id; (id = /call_id "([^"]+)"/.exec(answer)?.[1]); ) answer = await omp(session, "omp_await_result", { call_id: id });
		usage(session, 5200, { inputTokens: 4150, outputTokens: 130, cachedReadTokens: 5900, cachedWriteTokens: 0, thoughtTokens: 50 });
		if (session.steer) return "steered";
		say(session, `tool said ${answer}`);
		return "end_turn";
	}
	for (const [word, call] of Object.entries({
		RUNCMD: { name: "run_command", kind: "execute", title: "echo hi", rawInput: { CommandLine: "echo hi" } },
		EDITFILE: { name: "write_to_file", kind: "edit", title: "File a.txt", rawInput: { Path: "a.txt" }, locations: [{ path: "a.txt" }] },
		FOREIGNMCP: { name: "call_mcp_tool", kind: "execute", title: "MCP Tool lookup", rawInput: { Arguments: {}, ServerName: "omp", ToolName: "lookup" } },
	})) if (has(word)) {
		say(session, `native: ${await tool(session, call, async () => "hi")}`);
		return "end_turn";
	}
	think(session, "hmm ");
	think(session, "ok");
	say(session, "Привет ");
	await sleep(5);
	say(session, `turn ${session.history.length} on ${session.model}/${session.level} with ${blocks.length} block(s)`);
	usage(session, 1234, { inputTokens: 1000, outputTokens: 34, cachedReadTokens: 200, cachedWriteTokens: 0, thoughtTokens: 10 });
	return "end_turn";
}

async function prompt(session, blocks) {
	const text = blocks.map(block => block.text ?? "").join("\n");
	log({ prompt: session.id, blocks, history: session.history.length });
	session.history.push(text);
	writeFileSync(file(session.id), JSON.stringify({ id: session.id, history: session.history, model: session.model, level: session.level }));
	if (session.running) {
		// Real agy: the open prompt settles at once and the new one carries on with the open tool call.
		const previous = session.running;
		session.steer = true;
		previous.settle({ stopReason: "end_turn", usage: session.turnUsage });
		await previous.done;
		session.steer = false;
		say(session, `steered by: ${text}`, "step-9");
		return { stopReason: "end_turn" };
	}
	session.cancelled = false;
	session.abort = new AbortController();
	const running = {};
	const settled = new Promise(resolve => (running.settle = resolve));
	running.done = act(session, blocks.findLast(block => block.text)?.text ?? "", blocks)
		.then(stopReason => ({ stopReason: session.cancelled ? "cancelled" : stopReason, usage: session.turnUsage }))
		.catch(error => { if (session.cancelled) return { stopReason: "cancelled" }; throw error; })
		.finally(() => { session.running = undefined; });
	session.running = running;
	return Promise.race([settled, running.done]);
}

const methods = {
	initialize: () => ({
		protocolVersion: 1, agentInfo: { name: "agy", version: "1.6.2-fake" },
		agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, sessionCapabilities: { resume: {}, close: {} } },
	}),
	"session/new": async params => {
		if (scenario === "signed-out") throw new Error("Authentication required");
		const session = await open(params);
		return { sessionId: session.id, configOptions: options(session) };
	},
	"session/resume": async params => {
		if (!existsSync(file(params.sessionId))) throw new Error("session not found");
		const session = await open(params, JSON.parse(readFileSync(file(params.sessionId), "utf8")));
		return { configOptions: options(session) };
	},
	"session/set_config_option": ({ sessionId, configId, value }) => {
		const session = sessions.get(sessionId);
		if (configId === "model") {
			session.model = value;
			session.level = MODELS.find(entry => entry.id === value).level;
			sizeSoon(session);
		} else session.level = value;
		return { configOptions: options(session) };
	},
	"session/prompt": ({ sessionId, prompt: blocks }) => prompt(sessions.get(sessionId), blocks),
	"session/close": ({ sessionId }) => { log({ close: sessionId }); sessions.delete(sessionId); return {}; },
};

createInterface({ input: process.stdin }).on("line", async line => {
	const message = JSON.parse(line);
	if (!message.method) return waiting.get(message.id)?.(message.result);
	if (message.method === "session/cancel") {
		log({ cancel: message.params.sessionId });
		const session = sessions.get(message.params.sessionId);
		if (session?.running) { session.cancelled = true; session.abort.abort(); }
		return;
	}
	try {
		send({ id: message.id, result: await methods[message.method](message.params) });
	} catch (error) {
		send({ id: message.id, error: { code: -32000, message: error.message } });
	}
}).on("close", () => { log({ exit: process.pid }); process.exit(0); });
