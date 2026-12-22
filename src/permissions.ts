/**
 * Decides agy's permission requests by OMP's own approval settings. Calls to OMP's tools pass through,
 * because OMP applies its approvals when it runs them; this covers agy's built-in tools.
 */
import { isRecord, type Json } from "./acp.ts";

/** OMP's settings as they stand now. `undefined` means they could not be read: ask about everything. */
export type Rules = { mode: string; policies: Json; restrictedFolders: boolean; bashPatterns: boolean };
export type Situation = { rules: Rules | undefined; activeTools: ReadonlySet<string>; planMode: boolean; bridgeName: string };
export type Verdict = "allow" | "ask" | "deny";

type Tier = "read" | "write" | "exec";
const TIERS: Tier[] = ["read", "write", "exec"];
/** ACP tool kind -> OMP capability tier and the OMP tools whose availability and policies govern it. */
const KINDS: Record<string, { tier: Tier; tools: string[] }> = {
	read: { tier: "read", tools: ["read"] },
	search: { tier: "read", tools: ["read", "grep", "glob", "search", "find"] },
	edit: { tier: "write", tools: ["edit", "write"] },
	delete: { tier: "write", tools: ["edit", "write", "bash"] },
	move: { tier: "write", tools: ["edit", "write", "bash"] },
	execute: { tier: "exec", tools: ["bash"] },
};

export function isBridgeCall(call: Json, bridgeName: string): boolean {
	const args = call.rawInput ?? call.args;
	return call.name === "call_mcp_tool" && isRecord(args) && args.ServerName === bridgeName;
}

export function judge(call: Json, { rules, activeTools, planMode, bridgeName }: Situation): Verdict {
	if (isBridgeCall(call, bridgeName)) return "allow";

	// MCP servers configured in agy itself, web access, subagents and anything unknown: no OMP counterpart.
	const known = call.name === "call_mcp_tool" ? undefined : KINDS[String(call.kind)];
	const tier = known?.tier ?? "exec";
	if (known) {
		// A session without the matching OMP tool (read-only subagent, --tools, ...) must not get it through agy.
		if (!known.tools.some(tool => activeTools.has(tool))) return "deny";
		if (planMode && tier !== "read") return "deny";
	} else if (planMode) return "ask";

	if (!rules) return "ask";
	const policies = (known?.tools ?? []).map(tool => String(rules.policies[tool] ?? "").trim().toLowerCase());
	if (policies.includes("deny")) return "deny";
	// OMP checks these per path or per command, which agy's request does not let us do reliably.
	if (rules.restrictedFolders || (tier === "exec" && rules.bashPatterns)) return "ask";
	if (policies.includes("prompt")) return "ask";
	if (rules.mode === "yolo") return "allow";
	// OMP still prompts for dangerous commands under `bash: allow`; we cannot tell them apart, so exec asks.
	if (tier !== "exec" && policies.includes("allow")) return "allow";
	const ceiling: Tier = rules.mode === "write" ? "write" : "read";
	return TIERS.indexOf(tier) <= TIERS.indexOf(ceiling) ? "allow" : "ask";
}

export function describe(call: Json): string {
	const verb: Record<string, string> = {
		execute: "run a command",
		edit: "edit a file",
		delete: "delete a file",
		move: "move a file",
		read: "read a file",
		search: "search files",
		fetch: "fetch a URL",
	};
	const args = isRecord(call.rawInput) ? call.rawInput : isRecord(call.args) ? call.args : {};
	const isMcp = call.name === "call_mcp_tool";
	const action = isMcp ? `call ${args.ToolName} on the MCP server ${args.ServerName}` : (verb[String(call.kind)] ?? `use ${call.name ?? "a tool"}`);
	// The title can be shortened, so show what will actually run or be touched.
	const paths = (Array.isArray(call.locations) ? call.locations : []).map(location => location?.path).filter(Boolean);
	const detail = args.CommandLine ?? (paths.length > 0 ? paths.join("\n") : (isMcp ? JSON.stringify(args.Arguments) : (call.title ?? JSON.stringify(args))));
	const shown = String(detail ?? "");
	return `Antigravity wants to ${action}:\n${shown.length > 2000 ? `${shown.slice(0, 2000)}\n… (${shown.length - 2000} more characters)` : shown}`;
}
