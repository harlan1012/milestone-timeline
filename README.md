# Milestone Timeline

**English** · [简体中文](README.zh-CN.md) · [Download the latest release](https://github.com/harlan1012/milestone-timeline/releases/latest)

**Four AI sessions are open. Which one needs you?** Follow progress in Orca's right sidebar while you work. Switch back to a conversation when an agent needs a decision.

![Four sessions in a sample workspace. The sidebar shows progress on bookmarks, dark mode, a reading list import, and a cover check.](assets/cover-en.png)

## When to use it

### Find the session waiting for you

Codex is syncing bookmarks, Claude Code has finished dark mode, and Grok needs your approval to merge duplicate books. Antigravity (agy) has finished **1 of 2 steps** in the cover check. It has verified the dimensions and is checking for cropped titles. Look for **Needs input** to see which chat to open first. [See the session overview in Chinese](assets/sessions.png)

### See what's holding up a feature

Three agents are building full-text search. Expand the task to see that indexing is done, the interface is taking shape, and tests are still running. Each subagent shows its own progress, latest action, and elapsed time when available.

![The indexing agent has finished. The interface and test agents are working in parallel.](assets/agents.png)

### Pick up where you left off

Can you trust the reading totals? Switch to **All turns** and [review the previous two plans](assets/history.png). Once you see that background time is excluded, you can get back to plotting the weekly trend.

## What the timeline shows

- **Live plans.** Follow milestones and subtasks across Claude Code, Codex, Grok, and Antigravity (agy). See what's done, in progress, and still queued.
- **Step details.** Expand the [offline reading plan](assets/plan.png) to see that the cache rules are done and offline loading is still being tested. agy also marks skipped and failed steps and keeps follow-up requests in separate turns.
- **Work without a plan.** See a verified Orca item or the current task, along with recent actions such as reading files or running tests.
- **Time and usage.** Toggle elapsed time and estimated token usage separately. Model and reasoning settings appear when recorded.

## Get started

Windows, macOS and Linux share one package. You need Orca 1.4.312 or later and Git. On the [community listing](https://orca.dev/plugins/harlan1012/milestone-timeline), select **Open in Orca**. If the plugin is missing in the app, go to Settings → Plugins → All plugins, clear any filters, refresh the catalogs and search for `milestone-timeline`.

To install a specific version from the terminal, run the command below. On Linux, use `orca-ide` in place of `orca`.

```sh
orca plugin install harlan1012/milestone-timeline@v0.5.5
```

Review the requested access and follow Orca's approval prompt. Click the flag labeled **Milestones · 里程碑** in your workspace's right sidebar. The panel updates automatically. Try this prompt.

> Plan three steps for offline reading. Cover caching, loading without a connection, and reconnecting. Update the plan as you finish each step.

The read-only sidebar follows Orca’s interface language. It displays Simplified Chinese for Chinese locales and English otherwise. Session names and task text stay in their original language. If a language change does not appear immediately, reload the panel or restart Orca. Approve requests and edit tasks in the original chat. Structured agy plans work with both local CLI and native Orca sessions. Missing or ambiguous records can limit the view to a summary. Token estimates are for comparison only.

## Permissions and privacy

**Session data stays on your computer.** Milestone Timeline opens the databases, indexes and logs below for read-only access. It never writes to those sources or uploads data over the network. When local storage is available, the panel saves only the two display preferences for time and token usage.

Orca's `workspace:read` and `agent:read` permissions provide the current workspace, session list and status. The plugin runs as a `trusted-worker` with your user account's permissions. These two API permissions do not restrict the worker's file access.

| Local source | What the plugin reads and why |
| --- | --- |
| `~/.claude`, `~/.codex`, `~/.grok`, `~/.gemini/antigravity*` | User requests, assistant replies, tool calls and usage from matching session logs and local databases, to show plans, subtasks and progress. |
| Orca's `agent-session-domain.db`, `orca-profile-index.json` and `profiles/<id>/profile-state.db` | Records in `agent_session_records` and `journal_chat_state` to match sessions and titles to the active workspace, plus the active profile to identify the main chat. |
| Orca's `bot-items.sqlite` and `orchestration.db` | Item and dispatch records to verify linked Orca items and subagent assignments. A verified child task may run in another workspace. |
| Orca's `agy-sessions/<hash>/brain/…` and verified `GEMINI_HOME` session directories | Antigravity transcripts. If no transcript file is available, the plugin reconstructs the steps from that session's user messages, plan updates and Antigravity events in the `journal_items` table of `agent-session-domain.db`. |

**Orca data directory**　The plugin uses the active profile directory that Orca supplies through `ORCA_USER_DATA_PATH` to read the internal SQLite databases, JSON index and Orca session logs listed above. When the host supplies no path, the plugin uses the desktop default for your system.

- Windows — `%APPDATA%\orca`
- macOS — `~/Library/Application Support/orca`
- Linux — `$XDG_CONFIG_HOME/orca`, or `~/.config/orca` when unset

If the plugin cannot verify a match, it keeps the title or task summary supplied by the host. We will migrate to public Orca Host APIs as they make the corresponding data available.

Screenshots use sample data. [License](LICENSE)
