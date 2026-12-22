import assert from "node:assert/strict";
import { test } from "node:test";
import { describe, judge, type Rules } from "../src/permissions.ts";
import { BRIDGE, YOLO } from "./helpers.ts";

const RUN = { name: "run_command", kind: "execute", title: "rm …", rawInput: { CommandLine: "rm -rf build" } };
const EDIT = { name: "write_to_file", kind: "edit" };
const READ = { name: "read_file", kind: "read" };
const WEB = { name: "search_web", kind: "fetch" };
const mcp = (ServerName: string) => ({ name: "call_mcp_tool", kind: "execute", rawInput: { ServerName, ToolName: "x", Arguments: { a: 1 } } });
const all = new Set(["bash", "read", "edit", "write"]);
const verdict = (call: any, rules: Partial<Rules> | undefined = {}, extra = {}) =>
	judge(call, { rules: rules && { ...YOLO, ...rules }, activeTools: all, planMode: false, bridgeName: BRIDGE, ...extra });

test("follows OMP's approval mode", () => {
	const table: Array<[string, string[]]> = [
		["yolo", ["allow", "allow", "allow", "allow"]],
		["write", ["allow", "allow", "ask", "ask"]],
		["always-ask", ["allow", "ask", "ask", "ask"]],
		["always-ask-cached", ["allow", "ask", "ask", "ask"]],
		["something-new", ["allow", "ask", "ask", "ask"]],
	];
	for (const [mode, expected] of table) assert.deepEqual([READ, EDIT, RUN, WEB].map(call => verdict(call, { mode })), expected, mode);
});

test("follows per-tool policies, restricted folders and command patterns", () => {
	assert.equal(verdict(RUN, { policies: { bash: "deny" } }), "deny");
	assert.equal(verdict(RUN, { policies: { bash: "Prompt" } }), "ask");
	assert.equal(verdict(EDIT, { mode: "always-ask", policies: { edit: "allow" } }), "allow");
	assert.equal(verdict(EDIT, { policies: { edit: "allow", write: "deny" } }), "deny");
	assert.equal(verdict(RUN, { mode: "write", policies: { bash: "allow" } }), "ask", "dangerous commands still prompt in OMP");
	assert.equal(verdict(READ, { restrictedFolders: true }), "ask");
	assert.equal(verdict(RUN, { bashPatterns: true }), "ask");
	assert.equal(verdict(EDIT, { bashPatterns: true }), "allow");
});

test("fails closed", () => {
	const situation = { activeTools: all, planMode: false, bridgeName: BRIDGE };
	assert.equal(judge(READ, { ...situation, rules: undefined }), "ask", "unreadable settings");
	assert.equal(verdict(RUN, {}, { activeTools: new Set(["read"]) }), "deny", "OMP session without bash");
	assert.equal(verdict(RUN, {}, { planMode: true }), "deny");
	assert.equal(verdict(EDIT, {}, { planMode: true }), "deny");
	assert.equal(verdict(READ, {}, { planMode: true }), "allow");
	assert.equal(verdict(WEB, {}, { planMode: true }), "ask");
});

test("lets only OMP's own tool server through", () => {
	assert.equal(verdict(mcp(BRIDGE), { mode: "always-ask" }), "allow");
	assert.equal(verdict(mcp("omp"), { mode: "always-ask" }), "ask");
	assert.equal(judge({ ...RUN, rawInput: { ServerName: BRIDGE } }, { rules: { ...YOLO, mode: "write" }, activeTools: all, planMode: false, bridgeName: BRIDGE }), "ask");
});

test("shows the full command, not agy's short title", () => {
	assert.match(describe(RUN), /run a command:\nrm -rf build$/);
	assert.match(describe({ ...EDIT, locations: [{ path: "C:/x/a.txt" }] }), /edit a file:\nC:\/x\/a\.txt$/);
	assert.match(describe(mcp("other")), /call x on the MCP server other:\n\{"a":1\}$/);
});
