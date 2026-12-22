/** Finds the agy binary and asks it which models and thinking levels the signed-in account has. */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { AcpClient, agyCommand, type ConfigOption, type SessionInfo } from "./acp.ts";

export type AgyModel = { id: string; name: string; efforts: string[]; defaultEffort?: string; contextWindow?: number };
export type Catalog = { key: string; discoveredAt: string; agyVersion?: string; models: AgyModel[] };

/** Thinking levels OMP can offer. An agy level outside this list is still usable in agy, but not selectable. */
const OMP_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"];
/** agy reports a model's context size within ~250 ms of selecting it, and only when it differs from the last one. */
const SIZE_WAIT_MS = 300;
const LIST_TIMEOUT_MS = 6_000;

export function readJson<T>(file: string): T | undefined {
	try {
		return JSON.parse(readFileSync(file, "utf8")) as T;
	} catch {
		return undefined;
	}
}

/** Write then rename, so a second OMP process never reads half a file. */
export function writeJson(file: string, value: unknown): void {
	mkdirSync(dirname(file), { recursive: true });
	const temp = `${file}.${process.pid}.tmp`;
	writeFileSync(temp, JSON.stringify(value, null, "\t"));
	renameSync(temp, file);
}

export function findAgy(env: NodeJS.ProcessEnv = process.env): string {
	const override = env.OMP_AGY_BIN?.trim();
	if (override) {
		if (existsSync(override)) return override;
		throw new Error(`OMP_AGY_BIN points to a missing file: ${override}`);
	}
	const windows = process.platform === "win32";
	const dirs = (env.PATH ?? env.Path ?? "").split(delimiter).filter(Boolean);
	dirs.push(join(homedir(), ".local", "bin"));
	if (windows) dirs.push(join(homedir(), "AppData", "Local", "Programs", "agy"));
	else dirs.push("/usr/local/bin", "/opt/homebrew/bin");
	for (const dir of dirs) {
		const file = join(dir, windows ? "agy.exe" : "agy");
		if (existsSync(file)) return file;
	}
	throw new Error("Antigravity CLI (agy) was not found on PATH. Install it and sign in, or set OMP_AGY_BIN to its full path.");
}

/** `agy models` prints `id<TAB>Name (Level)` per variant. */
export function parseModelList(output: string): string[] {
	return output
		.split(/\r?\n/)
		.map(line => line.trim())
		.filter(line => /^[a-z0-9][\w.-]*\t\S/i.test(line));
}

function listVariants(binary: string): Promise<string[]> {
	const [command, args] = agyCommand(binary, ["models"]);
	return new Promise((resolve, reject) => {
		const child = execFile(command, args, { timeout: LIST_TIMEOUT_MS, windowsHide: true }, (error, stdout) => {
			const variants = parseModelList(stdout);
			if (variants.length > 0) resolve(variants);
			else reject(error ?? new Error("`agy models` listed no models"));
		});
		child.stdin?.end();
	});
}

const option = (info: SessionInfo | undefined, id: string): ConfigOption | undefined =>
	info?.configOptions?.find(entry => entry.id === id);

/** Select each model once in an unprompted ACP session and read its levels and context size. No inference. */
async function probe(client: AcpClient, cwd: string): Promise<AgyModel[]> {
	let size: number | undefined;
	let sized = () => {};
	client.onUpdate = (_id, update) => {
		if (update.sessionUpdate !== "usage_update" || !(update.size > 0)) return;
		size = update.size;
		sized();
	};
	const session: SessionInfo = await client.request("session/new", { cwd, mcpServers: [] });
	const models: AgyModel[] = [];
	for (const entry of option(session, "model")?.options ?? []) {
		const changed = new Promise<void>(resolve => {
			sized = resolve;
			setTimeout(resolve, SIZE_WAIT_MS);
		});
		const info: SessionInfo = await client.request("session/set_config_option", {
			sessionId: session.sessionId,
			configId: "model",
			value: entry.value,
		});
		await changed;
		const levels = option(info, "thought_level");
		const efforts = (levels?.options ?? []).map(level => level.value).filter(level => OMP_EFFORTS.includes(level));
		models.push({
			id: entry.value,
			name: entry.name ?? entry.value,
			efforts,
			...(levels?.currentValue && efforts.includes(levels.currentValue) ? { defaultEffort: levels.currentValue } : {}),
			...(size ? { contextWindow: size } : {}),
		});
	}
	await client.closeSession(session.sessionId!);
	if (models.length === 0) throw new Error("Antigravity offered no models. Run `agy` once in a terminal and check that you are signed in.");
	return models;
}

/**
 * Current catalog. `agy models` is cheap and leaves nothing behind, so it decides whether the last
 * probe still holds; only a changed list (or a new agy build, or `force`) probes again.
 */
export async function discover(binary: string, stateDir: string, force = false): Promise<Catalog> {
	const file = join(stateDir, "catalog.json");
	const { size, mtimeMs } = statSync(binary);
	let key: string | undefined;
	try {
		const variants = await listVariants(binary);
		key = createHash("sha256").update(JSON.stringify([size, mtimeMs, variants])).digest("hex");
	} catch {
		// Older or offline CLI: ask over ACP instead, which also yields the real error if there is one.
	}
	const cached = readJson<Catalog>(file);
	if (!force && key && cached?.key === key && cached.models?.length > 0) return cached;

	const cwd = join(stateDir, "probe");
	mkdirSync(cwd, { recursive: true });
	const client = await AcpClient.start(binary, cwd);
	try {
		const models = await probe(client, cwd);
		const catalog = { key: key ?? "", discoveredAt: new Date().toISOString(), agyVersion: client.agentInfo.version, models };
		writeJson(file, catalog);
		return catalog;
	} finally {
		await client.stop();
	}
}

/** Rows for OMP's model registry. */
export function toProviderModels(models: AgyModel[]): object[] {
	return models.map(model => ({
		id: model.id,
		name: model.name,
		reasoning: model.efforts.length > 0,
		...(model.efforts.length > 0
			? { thinking: { mode: "effort", efforts: model.efforts, ...(model.defaultEffort ? { defaultLevel: model.defaultEffort } : {}) } }
			: {}),
		input: ["text", "image"],
		supportsTools: true,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, // Covered by the Antigravity plan.
		contextWindow: model.contextWindow ?? 200_000,
		maxTokens: 64_000, // agy does not report an output limit; OMP only uses this for display and headroom.
	}));
}

