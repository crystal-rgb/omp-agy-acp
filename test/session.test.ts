import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { handoff } from "../src/session.ts";
import { BRIDGE, calls, harness, LOOKUP, MODEL, result, text, thinking, until, user } from "./helpers.ts";

const BASH = { name: "bash", description: "Run" };

test("streams thinking and text, sets the level, and reports usage and context", async () => {
	const h = harness();
	const { events, message } = await h.say("hello");
	const types = events.map(event => event.type);
	assert.deepEqual(types.filter((type, index) => type !== types[index - 1]), [
		"start", "thinking_start", "thinking_delta", "thinking_end", "text_start", "text_delta", "text_end", "done",
	]);
	assert.equal(thinking(message), "hmm ok");
	assert.equal(text(message), "Привет turn 1 on gemini-4-neon/low with 1 block(s)");
	assert.equal(message.stopReason, "stop");
	assert.deepEqual([message.api, message.provider, message.model], ["omp-agy-acp", "agy-acp", "gemini-4-neon"]);
	assert.deepEqual(
		{ ...message.usage, cost: message.usage.cost.total },
		{ input: 1000, output: 34, cacheRead: 200, cacheWrite: 0, totalTokens: 1234, contextTokens: 1234, reasoningTokens: 10, cost: 0 },
	);
	const { start } = h.log().find(entry => entry.start)!;
	assert.deepEqual(start, ["acp", "--stdio"], "plain agy acp, no permission bypass");
});

test("keeps one ACP session over turns, model and level changes, and sends only what is new", async () => {
	const h = harness();
	await h.say("one");
	h.messages.push({ role: "developer", content: "be brief" });
	const second = await h.say("two", { reasoning: "xhigh" });
	assert.match(text(second.message), /turn 2 on gemini-4-neon\/xhigh with 2 block/);
	const third = await h.say("three", { reasoning: "xhigh" }, { model: { ...MODEL, id: "claude-opus-5-5" } });
	assert.match(text(third.message), /turn 3 on claude-opus-5-5\/high/, "clamped to the highest level offered");
	const fourth = await h.say("four", { reasoning: undefined }, { model: { ...MODEL, id: "gemini-pro-orchestrator" } });
	assert.match(text(fourth.message), /turn 4 on gemini-pro-orchestrator/);
	assert.equal(h.log().filter(entry => entry.open).length, 1);
	const prompts = h.log().filter(entry => entry.prompt).map(entry => entry.blocks.map((block: any) => block.text));
	assert.deepEqual(prompts, [["one"], ["[Note from OMP]\nbe brief", "two"], ["three"], ["four"]]);
});

test("a note from OMP alone continues the session; a retried answer does not", async () => {
	const h = harness();
	await h.say("one");
	h.messages.push({ role: "developer", content: "job done" });
	assert.match(text((await h.step()).message), /turn 2 .* with 1 block/);
	h.messages.splice(1); // OMP's /retry drops the answer and asks again.
	assert.match(text((await h.step()).message), /turn 1/);
	assert.equal(h.log().filter(entry => entry.open).length, 2);
});

test("passes images through", async () => {
	const h = harness();
	h.messages.push(user([{ type: "text", text: "look" }, { type: "image", data: "aGk=", mimeType: "image/png" }]));
	await h.step();
	assert.deepEqual(h.log().find(entry => entry.prompt)!.blocks[1], { type: "image", data: "aGk=", mimeType: "image/png" });
});

test("runs OMP tools through OMP's loop within one ACP prompt", async () => {
	const h = harness();
	const first = await h.say("LOOKUP please");
	assert.equal(first.message.stopReason, "toolUse");
	const [call] = calls(first.message);
	assert.deepEqual([call.name, call.arguments], ["lookup", { key: "ключ 🔑" }]);
	assert.deepEqual([first.message.usage.input, first.message.usage.output], [4000, 100]);
	h.messages.push(result(call, "value-42"));
	const second = await h.step();
	assert.equal(text(second.message), "tool said value-42");
	assert.deepEqual([second.message.usage.input, second.message.usage.cacheRead, second.message.usage.contextTokens], [150, 5000, 5200], "usage per step, not cumulative");
	assert.equal(h.log().filter(entry => entry.prompt).length, 1);
	assert.equal(h.state.questions.length, 0, "OMP asks for its own tools itself");
	assert.doesNotMatch(thinking(first.message), /call_mcp_tool/);
	const open = h.log().find(entry => entry.open)!;
	assert.deepEqual(open.tools, ["lookup", "omp_await_result"]);
	assert.match(open.append, new RegExp(`ServerName "${BRIDGE}"`));
});

test("collects parallel tool calls into one step; failures and missing results reach agy as errors", async () => {
	const h = harness({ batchMs: 200 });
	const first = await h.say("PARALLEL");
	const both = calls(first.message);
	assert.equal(both.length, 2);
	h.messages.push(result(both[0], "not permitted", { isError: true }));
	const second = await h.step();
	assert.match(text(second.message), /not permitted/);
	assert.match(text(second.message), /did not run this tool call/);
	assert.deepEqual(h.log().filter(entry => entry.toolResult).map(entry => entry.toolResult.isError), [true, true]);
});

test("a tool that outlasts agy's MCP deadline is awaited, not lost", async () => {
	const h = harness({ replyWithinMs: 60 });
	const [call] = calls((await h.say("LOOKUP")).message);
	await new Promise(resolve => setTimeout(resolve, 300));
	h.messages.push(result(call, "late value"));
	const { message } = await h.step();
	assert.equal(text(message), "tool said late value");
	assert.equal(calls(message).length, 0);
});

test("a message sent while a tool runs steers the open turn", async () => {
	const h = harness();
	const [call] = calls((await h.say("LOOKUP")).message);
	h.messages.push(result(call, "v"), user("say BANANA instead"));
	const { message } = await h.step();
	assert.equal(text(message), "steered by: say BANANA instead");
	assert.equal(message.stopReason, "stop");
	assert.equal(h.log().filter(entry => entry.open).length, 1);
	assert.match(text((await h.say("next")).message), /turn 3/);
});

test("abort while streaming cancels agy and the session carries on", async () => {
	const h = harness();
	const abort = new AbortController();
	const { last, message } = await h.say("SLOW", { signal: abort.signal }, { onEvent: (event: any) => event.type === "text_delta" && abort.abort() });
	assert.deepEqual([last.type, last.reason, message.stopReason], ["error", "aborted", "aborted"]);
	assert.match(text(message), /^tick0/);
	await until(() => h.log().some(entry => entry.cancel));
	assert.match(text((await h.say("again")).message), /turn 2/);
	assert.equal(h.log().filter(entry => entry.open).length, 1);
});

test("abort before anything is sent never prompts agy", async () => {
	const h = harness();
	const abort = new AbortController();
	const pending = h.say("hi", { signal: abort.signal });
	abort.abort();
	assert.equal((await pending).message.stopReason, "aborted");
	assert.ok(!h.log().some(entry => entry.prompt));
	assert.match(text((await h.say("hello")).message), /with 2 block/, "both unsent messages arrive");
});

test("a turn OMP abandons at a tool call is cancelled, by agent_end or by the time limit", async () => {
	for (const limit of [undefined, 80]) {
		const h = harness(limit ? { parkedMs: limit } : {});
		await h.say("LOOKUP");
		if (!limit) await h.backend.endTurn("main");
		await until(() => h.log().some(entry => entry.cancel));
	}
});

test("errors reach OMP, and a retry of the same message works", async () => {
	const h = harness();
	const failed = await h.say("RPCERROR");
	assert.deepEqual([failed.last.type, failed.message.stopReason, failed.message.errorMessage], ["error", "error", "backend unavailable"]);
	h.messages.pop();
	await h.step();
	assert.equal(h.log().filter(entry => entry.prompt).length, 2);
	assert.equal(h.log().filter(entry => entry.open).length, 1);

	const auth = await h.say("AUTHERROR");
	assert.match(auth.message.errorMessage, /Authentication required\nRun `agy` in a terminal and sign in/);
	const quota = await h.say("QUOTA");
	assert.deepEqual([quota.message.stopReason, quota.message.errorStatus], ["error", 429]);
	assert.match(quota.message.errorMessage, /^Individual quota reached/);
	assert.equal((await h.say("MAXTOKENS")).message.stopReason, "length");
	const unknown = await h.say("x", {}, { model: { ...MODEL, id: "gone" } });
	assert.match(unknown.message.errorMessage, /no longer offers gone/);
});

test("a crashed agy is reported with its last words and restarted", async () => {
	const h = harness();
	await h.say("remember me");
	const crash = await h.say("CRASH");
	assert.match(crash.message.errorMessage, /exited \(code 7\): panic: boom/);
	assert.equal(text(crash.message), "partial");
	const { message } = await h.say("still there?");
	assert.equal(message.stopReason, "stop");
	assert.match(text(message), /turn 3 .* with 2 block/, "the failed message is sent again with the new one");
	assert.deepEqual(h.log().filter(entry => entry.open).map(entry => entry.resumed), [false, true]);
});

test("a missing binary is a normal error", async () => {
	const h = harness({ findBinary: () => { throw new Error("agy was not found"); } });
	assert.equal((await h.say("hi")).message.errorMessage, "agy was not found");
});

test("resumes the ACP session after OMP restarts, and after the tool set changes", async () => {
	const h = harness();
	await h.say("one");
	await h.restart();
	assert.match(text((await h.say("two")).message), /turn 2 .* with 1 block/);
	h.state.tools = [LOOKUP, BASH];
	assert.match(text((await h.say("three")).message), /turn 3 .* with 1 block/);
	const opens = h.log().filter(entry => entry.open);
	assert.deepEqual(opens.map(entry => entry.resumed), [false, true, true]);
	assert.equal(new Set(opens.map(entry => entry.open)).size, 1);
	assert.deepEqual(opens[2]!.tools, ["lookup", "bash", "omp_await_result"]);
	assert.deepEqual(readdirSync(`${h.stateDir}/sessions`), ["main.json"], "state stays in the agent directory");
});

test("a model that appeared after agy started becomes usable", async () => {
	const h = harness();
	await h.say("one");
	h.setScenario("new-model");
	h.backend.modelsChanged();
	assert.match(text((await h.say("two", {}, { model: { ...MODEL, id: "gemini-5" } })).message), /turn 2 on gemini-5\/low/);
});

test("branching, compaction and another model's turns start a new ACP session with a handoff", async () => {
	const h = harness();
	await h.say("one");
	await h.say("two");
	h.messages.splice(2); // Back to the first answer.
	const branched = await h.say("other two");
	assert.match(text(branched.message), /turn 1 .* with 2 block/);
	const [history, latest] = h.log().filter(entry => entry.prompt).at(-1)!.blocks;
	assert.match(history.text, /User: one[\s\S]*Assistant: Привет turn 1/);
	assert.doesNotMatch(history.text, /two/);
	assert.equal(latest.text, "other two");

	const image = { type: "image", data: "aGk=", mimeType: "image/png" };
	h.messages.splice(0, Infinity, user([{ type: "text", text: "Summary: we did things" }, image]), { role: "assistant", content: [] }); // Compaction.
	assert.match(text((await h.say("go on")).message), /turn 1/);
	const compacted = h.log().filter(entry => entry.prompt).at(-1)!.blocks;
	assert.match(compacted[0].text, /Summary: we did things/);
	assert.deepEqual(compacted.slice(1), [image, { type: "text", text: "go on" }]);

	h.messages.push(user("for claude"), { role: "assistant", content: [{ type: "text", text: "claude says" }] });
	assert.match(text((await h.say("back")).message), /turn 1/);
	assert.match(h.log().filter(entry => entry.prompt).at(-1)!.blocks[0].text, /claude says/);
	await h.backend.reset("main");
	assert.match(text((await h.say("after reset")).message), /turn 1/);
});

test("a compaction during a turn moves the turn to a new ACP session", async () => {
	const h = harness();
	await h.say("one");
	const step = await h.say("LOOKUP");
	const [call] = calls(step.message);
	h.messages.splice(0, Infinity, user("Summary: we did things"), step.message, result(call!, `fresh ${"r".repeat(9000)} end`));
	const next = await h.step();
	assert.equal(next.message.stopReason, "stop");
	assert.match(text(next.message), /turn 1 .* with 2 block/);
	const log = h.log();
	assert.equal(log.filter(entry => entry.open).length, 2);
	assert.equal(log.filter(entry => entry.cancel).length, 1, "the old turn is stopped");
	const [history, latest] = log.filter(entry => entry.prompt).at(-1)!.blocks;
	assert.match(history.text, /Summary: we did things[\s\S]*called lookup[\s\S]*fresh r{9000} end/, "the pending result arrives whole");
	assert.match(latest.text, /^Continue from where/);
	h.messages.push(next.message);
	assert.match(text((await h.say("two")).message), /turn 2 .* with 1 block/);
});

test("summaries, side questions and overlapping requests leave the conversation alone", async () => {
	const h = harness();
	await h.say("one");
	const summary = await h.step({}, { messages: [user("summarise")], tools: [], systemPrompt: ["You summarise."] });
	assert.match(text(summary.message), /turn 1 .* with 2 block/);
	assert.match(h.log().filter(entry => entry.prompt).at(-1)!.blocks[0].text, /<instructions>\nYou summarise/);
	await h.step({ sessionId: "main:side:1" }, { messages: [...h.messages, user("btw")] });
	const abort = new AbortController();
	const slow = h.say("SLOW", { signal: abort.signal });
	await until(() => h.log().some(entry => entry.blocks?.[0].text === "SLOW"));
	assert.equal((await h.step({}, { messages: [user("overlap")] })).message.stopReason, "stop");
	abort.abort();
	assert.equal((await slow).message.stopReason, "aborted");
	assert.match(text((await h.say("two")).message), /turn 3/);
	const log = h.log();
	const opened = log.filter(entry => entry.open).map(entry => entry.open);
	assert.equal(opened.length, 4);
	assert.deepEqual(log.filter(entry => entry.close).map(entry => entry.close).sort(), opened.slice(1).sort(), "side sessions are closed");
});

test("agy's own tools obey OMP's permissions and stay visible", async () => {
	const h = harness();
	h.state.tools = [BASH, { name: "edit" }];
	const allowed = await h.say("RUNCMD");
	assert.equal(text(allowed.message), "native: hi");
	assert.match(thinking(allowed.message), /▸ run_command: echo hi\n/);
	h.state.rules = { mode: "write", policies: {}, restrictedFolders: false, bashPatterns: false };
	const denied = await h.say("RUNCMD");
	assert.equal(text(denied.message), "native: User denied permission.");
	assert.match(thinking(denied.message), /✗ run_command: echo hi \(failed\)/);
	assert.deepEqual(h.state.questions, ["Antigravity wants to run a command:\necho hi"]);
	h.state.answer = true;
	assert.equal(text((await h.say("RUNCMD")).message), "native: hi");
	h.state.planMode = true;
	assert.match(text((await h.say("EDITFILE")).message), /denied/);
	h.state.planMode = false;
	h.state.answer = false;
	assert.match(text((await h.say("FOREIGNMCP")).message), /denied/, 'another server called "omp" is not trusted');
	const side = await h.step({ sessionId: "main:side:2" }, { messages: [user("RUNCMD")] });
	assert.match(text(side.message), /denied/);
});

test("parallel OMP sessions share one agy process", async () => {
	const h = harness();
	const [a, b] = await Promise.all([
		h.step({ sessionId: "sub-a" }, { messages: [user("LOOKUP")] }),
		h.step({ sessionId: "sub-b" }, { messages: [user("hello")] }),
	]);
	assert.equal(calls(a!.message).length, 1);
	assert.match(text(b!.message), /turn 1/);
	assert.equal(h.log().filter(entry => entry.start).length, 1);
	await h.backend.release("sub-b");
	assert.equal(h.log().filter(entry => entry.close).length, 1);
	await h.backend.stop();
	await until(() => h.log().some(entry => entry.exit));
});

test("the tool server rejects callers without its token", async () => {
	const h = harness();
	await h.say("hi");
	const [url] = h.log().find(entry => entry.open)!.mcp;
	assert.equal(new URL(url).hostname, "127.0.0.1");
	const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
	assert.equal((await fetch(url, { method: "POST", body })).status, 401);
	await h.done();
	assert.ok(!existsSync(h.dir));
});

test("a handoff keeps the opening summary and the latest messages within agy's message limit", () => {
	const long = Array.from({ length: 400 }, (_, i) => user(`message ${i} ${"ж".repeat(1000)}`));
	const result = { role: "toolResult", toolName: "bash", content: "y".repeat(9000) };
	const out = handoff([user("SUMMARY"), ...long, result]);
	assert.ok(Buffer.byteLength(out) < 188_000);
	assert.match(out, /SUMMARY/);
	assert.match(out, /message 399 /);
	assert.match(out, /earlier entries omitted/);
	assert.doesNotMatch(out, /message 5 /);
	assert.match(out, /y{9000}/, "an unanswered result stays whole");
	const answered = handoff([user("SUMMARY"), result, { role: "assistant", content: [{ type: "text", text: "ok" }] }]);
	assert.match(answered, /5400 characters omitted/);
	const huge = handoff([user("ж".repeat(200_000))]);
	assert.ok(Buffer.byteLength(huge) < 188_000 && !huge.includes("\uFFFD"));
});
