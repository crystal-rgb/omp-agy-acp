# omp-agy-acp

Use the official Antigravity CLI agent from inside Oh My Pi (OMP) and Tern.

The extension starts your own, unmodified `agy acp`, the [ACP server Google documents for other clients](https://antigravity.google/docs/cli/acp), and OMP acts as its interface. Antigravity stays the agent: it runs its own agent loop, with its own instructions, sign-in and quota.

Built for OMP 19.8.9 and AGY 1.6.2, tested on Windows only. No dependencies to install, no build step.

## How it relates to Google's terms

[Antigravity's terms](https://antigravity.google/terms) permit running the unmodified harness through its supported interfaces, including a third-party interface over ACP and added MCP servers. This extension is built on those two:

- **Unmodified `agy`**, started with its documented `acp` command. Nothing in it is patched or bypassed.
- **No credentials.** It never reads, copies or refreshes your sign-in, and never contacts Google's servers itself. Only `agy` does.
- **Only what `agy` offers.** It lists the models `agy` reports for your account and adds no others.
- **Permission checks stay on.** It never uses `--dangerously-skip-permissions`.
- **One person, one account.** It has no account switching, pooling or sharing. Please don't use it for that.

This is an unofficial project, not affiliated with or approved by Google or OMP. The terms also forbid using the harness as a raw model proxy for another agent, and Google may see this differently: OMP lists Antigravity in its model picker, and sends its summaries and side questions to it as separate conversations. In November 2026, under earlier terms, [Google staff said](https://discuss.ai.google.dev/t/policy-question-omp-hosting-unmodified-antigravity-acp-for-one-user/199753) a similar OMP extension was not permitted on personal plans. Violations can lead to suspended Antigravity access, so read the terms and decide for yourself. OMP also supports Gemini API keys and [eligible Google AI Ultra plans](https://aistudio.google.com/docs/google-ai-plan-in-other-apps).

## Install

1. Check that `agy` works on its own and is on `PATH` (or set `OMP_AGY_BIN` to the full path of `agy.exe`).

2. Download this repository into OMP's extensions folder:

   ```powershell
   git clone https://github.com/crystal-rgb/omp-agy-acp "$(omp config path)\extensions\omp-agy-acp"
   ```

3. Restart OMP or Tern and pick an `agy-acp/…` model with `/model`. The first model list takes about 8 seconds.

Tern uses the same folder as OMP when `PI_CODING_AGENT_DIR` is set. To update, run `git pull` in that folder. To uninstall, delete it, and the `agy-acp` state folder in the agent directory.

On the command line, give the thinking level separately: `omp --model agy-acp/gemini-4-neon --thinking low`.
OMP rejects `model:low` there for any model that comes from an extension.

## Use

| | |
|---|---|
| F5 in the model picker | Ask `agy` for the current model list, without a restart |
| `/agy` | Status: binary, version, models, current conversation, last discovery error |
| `/agy refresh` | Same as F5, but also re-reads every model's levels and context size |
| `/agy reset` | Start a new Antigravity conversation, handing over this session's history |

## How it works

- **Models** come from `agy models`. Levels and context sizes come from an ACP session that is never prompted. There is no built-in fallback list that could go stale.
- **Sessions**: each OMP session has one ACP session, resumed after a restart. After a branch, a compaction (also one in the middle of a turn) or turns by another provider, a new ACP session starts with the history as text.
- **Context**: OMP shows the context size `agy` reports and compacts by its own `compaction.*` settings, by default at 690,000 tokens for these 1M models, and at 200,000 after five idle minutes. `agy` has an auto-compact setting of its own; OMP is not told when that runs.
- **OMP's tools** reach `agy` through a local MCP server (127.0.0.1, random token). OMP runs them itself, with its own approvals, hooks and display.
- **Antigravity's built-in tools** ask first. The answer follows `tools.approvalMode`, `tools.approval`, restricted folders, bash patterns and plan mode. A tool the OMP session does not have is refused, and so is anything that needs a question when there is nobody to ask.
- **State** is in `agy-acp` inside OMP's agent directory: the model list, the OMP-to-ACP session links and the MCP server name. Antigravity keeps the conversations themselves in its own folder.

## Limitations

- **OMP's system prompt, `AGENTS.md` handling and skills are not sent.** `agy` stays the agent, with its own instructions and context files. Only a short note about OMP's tools is added, through AGY's own option for that.
- **Antigravity's built-in tools show as `▸` lines in the thinking block**, not as OMP tool boxes, and OMP's `tool_call` hooks do not see them.
- **"Allow for this session" does not exist for built-in tools**: each request is allowed once or denied.
- **Thinking cannot be switched off.** "Off" uses the model's lowest level.
- **Handoffs are lossy**: about 180,000 bytes (AGY's limit for one message), with long older tool results shortened. Anything beyond that in a single message of your own is reportedly cut off by AGY.
- **OMP tools running over 2.5 minutes** make `agy` poll for the result, which uses a little quota. After 30 minutes the turn is cancelled.
- **OMP's side requests** (summaries, `/btw`) each use a separate short Antigravity conversation. These, and the one from model discovery, stay in Antigravity's history.
- **Output limit**: `agy` does not report one, so the 64K shown in OMP is a placeholder. Costs show as 0 because the plan covers them, and remaining quota is not shown.
- **No slow mode**: `agy acp` has no cheaper or slower tier to select, so OMP's `/slow` does not apply. A lower thinking level is the available control.
- **Approval settings** are read through an internal OMP function, because there is no public one. If an OMP update breaks that, every built-in tool request asks.

## Tests

```powershell
npm test
```

The tests use a simulated `agy` (`test/fake-agy.mjs`), so they need no login and use no quota.

MIT. Parts are adapted from `pi-antigravity` by Rahul Arya; see `LICENSE`.
