# PI-COMPUTER

A [pi](https://github.com/earendil-works/pi-coding-agent) extension that folds tool calls and thinking blocks into one-line rows, with short labels written by a cheap model.

- Tool calls: `▸ ✓ bash  SCANNING. checking disk usage on nimbus · 3.0s`, with an optional futuristic sci-fi computer catch phrase in capitals.
- Thinking blocks: one row of 1-3 lines: a witty 2-3 word aside in capitals, then clipped notes with the subject and filler dropped, e.g. `SISYPHEAN TASK. Weighing mcp-proxy vs supergateway. Checking firewall, Tailscale next.`
- Click a row, or press ctrl+o, to expand it. `/collapse [on|off|ai on|ai off]` switches the behaviour.

## Install

As a pi package: `pi install git:github.com/KennethDale/PI-COMPUTER`, or from a local clone: `pi install ~/projects/pi-computer` (edits load on `/reload`). The extension is `extensions/collapse.ts`.

Labels come from the model set in `AI_MODEL` (default `opencode-go/deepseek-v4.1-flash`). Change it to a model you have. Prompts are `SYSTEM` (tools) and `THINK_SYSTEM` (thinking). Labels are cached in `~/.pi/agent/collapse-labels.json`.

Click a folded row (a tool call or a thinking row) to open it in a window: the same row on top, then the full call and its output, or the full thinking. Esc, `q` or a single click anywhere (in the window or outside it; a drag to select text does not count) closes it (that click does nothing else); arrows, page keys, home/end or the mouse wheel scroll. (Clicks need pi's fullscreen mode, the default.) ctrl+o still unfolds every row in place.

Row colours (the capitalised phrase): thinking yellow, bash blue, file tools green, web cyan, MCP magenta, codemode violet, subagent pink, skills and other tools teal; a call the guard asked about is orange, one it blocked red.
