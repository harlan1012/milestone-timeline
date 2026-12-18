# Milestone Timeline

[简体中文](README.md) · **English** · [Download the latest release](https://github.com/harlan1012/milestone-timeline/releases/latest)

**Four AI sessions are open. Which one needs you?** Follow progress in Orca's right sidebar while you work. Switch back to a conversation when an agent needs a decision.

![Four sessions in a sample workspace. The sidebar shows progress on bookmarks, dark mode, a reading list import, and a cover check.](assets/cover-en.png)

## When to use it

### Find the session waiting for you

Codex is syncing bookmarks, Claude Code has finished dark mode, and Grok needs your approval to merge duplicate books. Antigravity (agy) has finished **1 of 2 steps** in the cover check. It has verified the dimensions and is checking for cropped titles. Look for **待确认** (Needs input) to see which chat to open first. [See the session overview](assets/sessions.png)

### See what's holding up a feature

Three agents are building full-text search. Expand the task to see that indexing is done, the interface is taking shape, and tests are still running. Each subagent shows its own progress, latest action, and elapsed time when available.

![The indexing agent has finished. The interface and test agents are working in parallel.](assets/agents.png)

### Pick up where you left off

Can you trust the reading totals? Switch to **全部轮次** (All turns) and [review the previous two plans](assets/history.png). Once you see that background time is excluded, you can get back to plotting the weekly trend.

## What the timeline shows

- **Live plans.** Follow milestones and subtasks across Claude Code, Codex, Grok, and Antigravity (agy). See what's done, in progress, and still queued.
- **Step details.** Expand the [offline reading plan](assets/plan.png) to see that the cache rules are done and offline loading is still being tested. agy also marks skipped and failed steps and keeps follow-up requests in separate turns.
- **Work without a plan.** See a verified Orca item or the current task, along with recent actions such as reading files or running tests.
- **Time and usage.** Toggle elapsed time and estimated token usage separately. Model and reasoning settings appear when recorded.

## Get started

Requires Orca 1.4.312 or later and Git.

```sh
orca plugin install harlan1012/milestone-timeline@v0.5.3
```

Review the requested access and follow Orca's approval prompt. Click the flag labeled **里程碑** in your workspace's right sidebar. The panel updates automatically. Try this prompt.

> Plan three steps for offline reading. Cover caching, loading without a connection, and reconnecting. Update the plan as you finish each step.

The read-only interface is currently in Simplified Chinese. Approve requests and edit tasks in the original chat. Structured agy plans work with both local CLI and native Orca sessions. Missing or ambiguous records can limit the view to a summary. Token estimates are for comparison only.

**Privacy and access.** Orca asks for read access to workspace and agent information. The plugin runs in a trusted worker process with your user account's permissions. It reads session records locally without modifying or uploading them. Screenshots use sample data. [License](LICENSE)
