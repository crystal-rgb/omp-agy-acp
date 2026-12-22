/** Oh My Pi extension: Antigravity models, run by the official `agy acp` agent. */
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { AssistantMessageEventStream, normalizeSchemaForMCP, toolWireSchema } from "@oh-my-pi/pi-ai";
import { getAgentDir, settings } from "@oh-my-pi/pi-coding-agent";
import { errorText, type Json } from "./acp.ts";
import { discover, findAgy, readJson, toProviderModels, writeJson, type Catalog } from "./catalog.ts";
import type { Rules } from "./permissions.ts";
import { Backend } from "./session.ts";

const PROVIDER = "agy-acp";
const API = "omp-agy-acp";

const stateDir = join(getAgentDir(), PROVIDER);

/**
 * agy knows OMP's tool server under this name, and calls to it skip our permission check. The random
 * part keeps a server that a repository or agy's own config calls "omp" from passing as ours.
 */
function bridgeName(): string {
	const file = join(stateDir, "install.json");
	const saved = readJson<Json>(file)?.bridgeName;
	if (typeof saved === "string" && /^omp-[0-9a-f]{8}$/.test(saved)) return saved;
	const name = `omp-${randomBytes(4).toString("hex")}`;
	writeJson(file, { bridgeName: name });
	return name;
}

/** The extension API has no approval query, so read the settings themselves. */
function rules(): Rules | undefined {
	try {
		const read = (id: string): any => (settings as any).rawValue({ id, segments: id.split("."), definition: {} });
		const filled = (value: unknown) => value !== undefined && !(Array.isArray(value) && value.length === 0);
		return {
			mode: read("tools.approvalMode") ?? "yolo", // OMP's own default.
			policies: read("tools.approval") ?? {},
			restrictedFolders: filled(read("tools.restrictedFolders")),
			bashPatterns: filled(read("bash.patterns")),
		};
	} catch {
		return undefined;
	}
}

type LiveSession = { pi: any; ctx: any };
/** OMP loads this module once and binds it per session, subagents included. */
const live = new Map<string, LiveSession>();

let backend: Backend | undefined;
const getBackend = () =>
	(backend ??= new Backend(
		{
			createStream: () => new AssistantMessageEventStream(),
			toolSpec: tool => ({
				name: tool.name,
				description: tool.description ?? "",
				inputSchema: normalizeSchemaForMCP(toolWireSchema(tool)) as Json,
			}),
			rules,
			session: id => {
				// Advisors and `/fresh` stream under an id of their own.
				const session = live.get(id) ?? (live.size === 1 ? [...live.values()][0] : undefined);
				if (!session) return undefined;
				const { pi, ctx } = session;
				return {
					hasTools: () => pi.getActiveTools().length > 0,
					planMode: () => ctx.sessionModes?.getState().plan.status === "active",
					ask: async (question, signal) => ctx.hasUI && (await ctx.ui.select(question, ["Allow once", "Deny"], { signal })) === "Allow once",
				};
			},
		},
		{ stateDir, findBinary: findAgy, bridgeName: bridgeName() },
	));

let discovery: Promise<Catalog> | undefined;
let lastError: string | undefined;
let lastKey: string | undefined;
function catalog(force = false): Promise<Catalog> {
	discovery ??= discover(findAgy(), stateDir, force)
		.then(
			found => {
				lastError = undefined;
				if (force || (lastKey !== undefined && lastKey !== found.key)) backend?.modelsChanged();
				lastKey = found.key;
				return found;
			},
			error => {
				lastError = errorText(error);
				throw error;
			},
		)
		.finally(() => {
			discovery = undefined;
		});
	return discovery;
}

export default function agyAcp(pi: any): void {
	pi.registerProvider(PROVIDER, {
		// OMP requires both; neither is used. AGY talks to Google with its own login.
		baseUrl: "https://agy-acp.invalid/",
		apiKey: "agy-managed",
		api: API,
		streamSimple: (model: any, context: any, options: any) => getBackend().stream(model, context, options),
		fetchDynamicModels: async () => toProviderModels((await catalog()).models),
	});

	let current: string | undefined;
	const bind = async (_event: unknown, ctx: any) => {
		const id: string = ctx.sessionManager.getSessionId();
		if (current !== undefined && current !== id) {
			live.delete(current);
			await backend?.release(current);
		}
		current = id;
		live.set(id, { pi, ctx });
	};
	for (const event of ["session_start", "session_switch", "session_branch", "before_agent_start"]) pi.on(event, bind);
	pi.on("agent_end", () => (current === undefined ? undefined : backend?.endTurn(current)));
	pi.on("session_shutdown", async () => {
		if (current !== undefined) {
			live.delete(current);
			await backend?.release(current);
		}
		if (live.size === 0) await backend?.stop();
	});

	pi.registerCommand("agy", {
		description: "Antigravity: status, refresh (re-read models), reset (new Antigravity conversation)",
		getArgumentCompletions: (prefix: string) =>
			["status", "refresh", "reset"].filter(value => value.startsWith(prefix)).map(value => ({ value, label: value })),
		handler: async (args: string, ctx: any) => {
			const id: string = ctx.sessionManager.getSessionId();
			try {
				switch (args.trim() || "status") {
					case "status": {
						const known = readJson<Catalog>(join(stateDir, "catalog.json"));
						const lines = [
							`Antigravity CLI: ${findAgy()}${known?.agyVersion ? ` (${known.agyVersion})` : ""}`,
							known ? `Models: ${known.models.length}, read ${known.discoveredAt}` : "Models: not read yet",
							`Conversation: ${backend?.acpSessionId(id) ?? "none loaded"}`,
							`State: ${stateDir}`,
							...(lastError ? [`Last discovery error: ${lastError}`] : []),
						];
						ctx.ui.notify(lines.join("\n"), lastError ? "warning" : "info");
						return;
					}
					case "refresh": {
						const found = await catalog(true);
						await ctx.modelRegistry.refreshProvider(PROVIDER, "online");
						ctx.ui.notify(`Antigravity models: ${found.models.map(model => model.name).join(", ")}`, "info");
						return;
					}
					case "reset":
						await getBackend().reset(id);
						ctx.ui.notify("The next message starts a new Antigravity conversation with this session's history.", "info");
						return;
					default:
						ctx.ui.notify("Usage: /agy [status|refresh|reset]", "warning");
				}
			} catch (error) {
				ctx.ui.notify(`Antigravity: ${errorText(error)}`, "error");
			}
		},
	});
}
