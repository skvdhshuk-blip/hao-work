---
title: Summaries on request, reverts that work
---

## App

### New
- **Chat: `/compact` summarizes the conversation and the agent carries on from that summary.** It covers the turns since the last compaction, and the chat keeps every message you have.
- **Chat: Revert to this message hides the turns after it, and the next message drops them for good.** Restore brings them back, and files in the workspace stay as they are.
- Composer: `@` lists the project's files, the ones whose name matches your text first.
- Chat: a `!` command runs in the session's folder and streams its output into the chat. Stop ends that command, and stopping the turn takes its commands with it.
- Integrations: the providers you can connect are listed with their sign-in methods. Save a key, sign in through the browser, and rename or remove a saved account.

### Improvements
- Models: a new session starts on the first provider you have connected. A local server without a key is never picked, and with nothing connected there is no default model.

### Fixes
- **Chat: a message with attached context sends again.** A quote, a terminal selection, an inline comment or pinned knowledge in a message made the send fail.
- Chat: a saved slash command runs its own prompt, with `$ARGUMENTS` and `$1` filled from what you typed after it.
- Chat: a message you send while the agent waits for your approval waits for the answer and runs after it.
- Providers: a run on Z.AI, Volcano Engine Ark or Baidu Qianfan no longer stops on a 404 from the provider.
- Work status: a pinned message older than the loaded part of the conversation shows its text.
- Sessions: a session left running by a closed app reads idle again, and a turn whose last text failed to save still ends.
- Usage: the usage cards and dictation read the provider keys saved in the app.
- Updates: the app stops offering an OpenCode update.
- Images: a provider set to describe images with a vision model works when its address has no `/v1` at the end.
