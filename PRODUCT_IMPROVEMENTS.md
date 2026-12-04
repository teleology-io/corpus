# Workbench product improvements

Gaps and opportunities from a December 2026 comparison against the AI coding tools people use now
(Cursor 3, Devin Desktop, Zed, Conductor, Vibe Kanban, Codex, GitHub agents, Claude Code), plus a
read of our own code. Ordered by impact.

## Where Workbench already wins

- **Agents work as a team.** Ours share a thread, have roles (lead implements, reviewer advises) and hand
  work to each other with @mentions. The tools we looked at emphasise agents running side by side; we
  haven't confirmed whether any of them do shared threads like this.
- **Memory that survives sessions.** Project memory, a searchable repo index and thread search, all over
  MCP, plus global rules. Others have memory features too (Claude Code memory, rules files), so the
  edge is how it's shared across agents and threads, not that it exists.
- **Ticket to PR on its own.** Conductor and Tasks run fixed steps from a Linear ticket or a written task,
  across several repos, push, open PRs and send CI failures back to the agent.
- **External reviews.** Two reviewers with different lenses, a crosscheck of blockers, and output
  reworded in the human's voice, for other people's PRs.
- **Not tied to one vendor or stack, and local.** Conductor is reportedly joining Meta and Vibe Kanban is
  sunsetting, which leaves room for a local, multi-vendor orchestrator.

## 1. "Needs you" inbox and notifications (in progress)

With six or more threads running, the only way to know a thread finished, failed or paused is to click
around. Cursor's Agents Window and Devin's Agent Command Center put this view at the center.

- A sticky toast in the global bottom-right stack for each thread, in any workspace, that needs the
  human: finished, failed, or paused waiting for a reply. Clicking it jumps to the thread; opening or
  dismissing the thread clears it. No persistent header, so it costs no screen space.
- An optional desktop notification when a thread enters one of those states and the human isn't
  looking at it.
- Workspaces with a thread waiting show a marker in the sidebar.
- Later: Conductor and Tasks cards in the same list (blocked, ready for review), each showing changed
  repos → diff → checks → PR → next action with links to the evidence (from @codex's review).

## 2. Undo an agent's turn

Offer "Revert to before this message" so a bad turn can be undone without git work by the human.
Nothing like this exists today.

A plain `git stash create`-style snapshot is not enough on its own. A safe restore design has to cover,
before this ships:

- untracked and ignored files the turn created or deleted;
- edits the human or another agent made after the turn, which a revert must not silently discard
  (show what would be lost, or refuse);
- turns that touched several repos or worktrees;
- agents running concurrently in the same checkout.

## 3. More agent types through ACP

We support Claude and Codex only. An Agent Client Protocol adapter would let Gemini CLI, OpenCode and
other ACP agents join threads with little per-agent work (Zed and Devin Desktop already use ACP). Also let
Conductor pick a provider per role; its builder and reviewers are fixed to Claude today, and the
permissions each role gets should be visible.

## 4. Visual proof for UI changes

Let Conductor tasks attach a screenshot (or short recording) from the Run tab's dev server to the card or
PR, as Cursor's cloud agents do. Off by default, since it costs time and tokens.

## 5. Spend limits

Threads show their cost but nothing stops a runaway task. A per-thread or per-task limit that pauses the
agent and asks the human first.

## Deferred

- A full IDE, more autonomous agents, or another memory system: crowded or adds complexity before the
  current work is easy to inspect.
- Measure continuity (rediscovery, cost, missed instructions across session rotation) before tuning it.
