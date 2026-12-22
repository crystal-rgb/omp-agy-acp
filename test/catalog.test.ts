import assert from "node:assert/strict";
import { test } from "node:test";
import { discover, findAgy, parseModelList, readJson, toProviderModels } from "../src/catalog.ts";
import { FAKE, sandbox } from "./helpers.ts";

test("reads models, thinking levels and context sizes, and caches them until the list changes", async () => {
	const box = sandbox();
	const probes = () => box.log().filter(entry => entry.open).length;
	const first = await discover(FAKE, box.stateDir);
	assert.deepEqual(first.models, [
		{ id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high", contextWindow: 1048576 },
		{ id: "claude-opus-5-5", name: "Claude Opus 5.5", efforts: ["low", "medium", "high"], defaultEffort: "medium", contextWindow: 1000000 },
		{ id: "gemini-pro-orchestrator", name: "Gemini Pro Orchestrator", efforts: [], contextWindow: 1048576 },
	]);
	assert.equal(first.agyVersion, "1.6.2-fake");
	assert.equal(probes(), 1);

	assert.deepEqual(await discover(FAKE, box.stateDir), first);
	assert.equal(probes(), 1, "unchanged list: no new probe");

	box.setScenario("new-model");
	const next = await discover(FAKE, box.stateDir);
	assert.equal(next.models.at(-1)!.id, "gemini-5");
	assert.equal(next.models.at(-1)!.contextWindow, 2097152);
	assert.equal(probes(), 2);

	await discover(FAKE, box.stateDir, true);
	assert.equal(probes(), 3, "force probes again");
	assert.ok(!box.log().some(entry => entry.prompt), "discovery never prompts");
	box.cleanup();
});

test("falls back to ACP when `agy models` fails, and reports the real error when that fails too", async () => {
	const box = sandbox("no-models-command");
	assert.equal((await discover(FAKE, box.stateDir)).models.length, 3);
	box.setScenario("signed-out");
	await assert.rejects(discover(FAKE, box.stateDir), /Authentication required/);
	box.setScenario("crash-on-start");
	await assert.rejects(discover(FAKE, box.stateDir, true), error => {
		assert.match(String(error), /exited \(code 3\).*fatal/);
		assert.doesNotMatch(String(error), /SECRETSECRET/);
		return true;
	});
	assert.equal(readJson<any>(`${box.stateDir}/catalog.json`).models.length, 3, "a failed refresh keeps the last catalog on disk");
	box.cleanup();
});

test("maps models to OMP registry rows", () => {
	const [row, plain] = toProviderModels([
		{ id: "a", name: "A", efforts: ["low", "high"], defaultEffort: "high", contextWindow: 5 },
		{ id: "b", name: "B", efforts: [] },
	]) as any[];
	assert.deepEqual(row.thinking, { mode: "effort", efforts: ["low", "high"], defaultLevel: "high" });
	assert.equal(row.reasoning, true);
	assert.equal(row.contextWindow, 5);
	assert.equal(plain.reasoning, false);
	assert.equal(plain.thinking, undefined);
});

test("parses only model lines and explains a missing binary", () => {
	assert.deepEqual(parseModelList("Fetching...\r\na-low\tA (Low)\r\nnot a model\r\n"), ["a-low\tA (Low)"]);
	assert.throws(() => findAgy({ OMP_AGY_BIN: "Z:/nope/agy.exe" }), /OMP_AGY_BIN points to a missing file/);
	assert.equal(findAgy({ OMP_AGY_BIN: FAKE }), FAKE);
});
