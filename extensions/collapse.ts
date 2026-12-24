/**
 * Collapse: folds tool calls (shell, MCP, codemode, reads...) to one line each,
 * like pi's "Thinking..." fold:  ▸ ✓ bash  checking the container logs · 3.0s
 * Each thinking block gets its own line too — the few-word intent, since the
 * calls after it are its result:  ▸ Thinking... planning the redeploy of the app container
 * A cheap model writes those intents; until one arrives the block's title or
 * first sentence shows. Rows sit tight together — no blank lines between them —
 * and what each label cost goes to the ledger behind /quota. Click a folded tool
 * row to open it in a window (its row on top, then the full call and output; esc
 * or a click anywhere closes it; arrows, page keys or the wheel scroll); ctrl+o
 * opens or closes them all in place. Failed calls add one red line with the error.
 * `/collapse [on|off]` switches the behaviour.
 */
import { AssistantMessageComponent, type ExtensionAPI, getMarkdownTheme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Box, Container, Markdown, matchesKey, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

/** false = thinking streams in pi's own block (hideThinkingBlock: false) instead of a one-line intent row. */
const FOLD_THINKING = true;

/** Tools whose output the user needs to see in the thread. */
const EXEMPT = new Set(["questionnaire"]);

const oneLine = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim();

function argSummary(args: any): string {
	if (!args || typeof args !== "object") return "";
	const pick = args.command ?? args.path ?? args.file_path ?? args.pattern ?? args.url ?? args.query ?? args.task;
	if (pick) return (args.agent ? `${args.agent}: ` : "") + oneLine(pick);
	if (typeof args.code === "string") {
		// codemode: lead with the tools it calls, then its first comment/line.
		const names = [...new Set([...args.code.matchAll(/tools\.([\w]+)\(/g)].map((m: RegExpMatchArray) => m[1]))];
		const first = oneLine(args.code.split("\n").find((l: string) => l.trim() && !l.trim().startsWith("// @options")) ?? "");
		return names.length ? `${names.join(", ")} · ${first}` : first;
	}
	return oneLine(Object.values(args).find((v: unknown) => typeof v === "string"));
}

const fmtDur = (ms: number) => (ms < 1000 ? `${ms}ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`);

/** mcp__browse__navigate -> browse › navigate */
const label = (name: string) => {
	const m = name.match(/^mcp__(.+?)__(.+)$/);
	return m ? `${m[1]} › ${m[2]}` : name;
};

/** A read of SKILL.md, or a script run from a skills/<name>/ dir, is shown as that skill. */
function skillOf(toolName: string, args: any): string | undefined {
	if (toolName !== "read" && toolName !== "bash") return undefined;
	const m = `${args?.path ?? args?.file_path ?? ""} ${args?.command ?? ""}`.match(/skills\/([\w.-]+)\/(SKILL\.md|scripts\/([\w./-]+))?/);
	if (!m) return undefined;
	return m[2] === "SKILL.md" ? `${m[1]} (load)` : m[3] ? `${m[1]}: ${m[3]}` : m[1];
}

/** A leading all-caps stock phrase ("ALERT. ALERT.", "SCANNING.") and the rest of the line. */
const CAPS_ON = "\x1b[1;38;5;178m"; // thinking rows: bold deep yellow
const CAPS_ON_TOOL = "\x1b[1;38;5;37m"; // other tool rows and skills: bold teal
/** The caps phrase on a tool row is coloured by kind of tool. */
const capsFor = (name: string, skill: boolean): string => {
	const c = skill ? 37
		: name === "bash" ? 33 // blue
		: /^(read|edit|write|grep|find|ls)$/.test(name) ? 71 // green: files
		: /^web_/.test(name) ? 44 // cyan: the web
		: name.startsWith("mcp__") ? 170 // magenta: MCP servers
		: name === "codemode" ? 141 // violet
		: name === "subagent" ? 211 // pink
		: 37;
	return `\x1b[1;38;5;${c}m`;
};
const GUARD_ROW_CAPS = "\x1b[1;38;5;208m", GUARD_ROW_BLOCKED = "\x1b[1;38;5;196m"; // rows the guard asked about / blocked
const CAPS_OFF = "\x1b[22;39m";
/** "plex-collections: scripts/x" -> only "plex-collections:" coloured, the rest dim; "name (load)" -> name coloured. */
const skillRow = (text: string, dim: (t: string) => string) => {
	const m = text.match(/^([\w.-]+:?)(.*)$/s);
	return m ? SKILL_COLOR(m[1]) + dim(m[2]) : dim(text);
};
const SKILL_COLOR = (t: string) => `\x1b[1;38;5;30m${t}${CAPS_OFF}`; // skill rows: bold dark teal, the "skill" label and the skill name
const GUARD_CAPS = "\x1b[1;38;5;202m"; // guard rows: bold red-orange stock phrase
const GUARD_TEXT = (t: string) => `\x1b[38;5;208m${t}\x1b[39m`; // then orange
/** When the guard's reviewer gave no phrase (off, failed): a stand-in, the same one for the same call. */
const GUARD_GLIBS: Record<string, string[]> = {
	asked: ["PRIVILEGE ESCALATION PENDING.", "AWAITING AUTHENTICATION.", "INTERRUPT RAISED.", "MANUAL OVERRIDE REQUIRED."],
	reviewed: ["CHECKSUM VERIFIED.", "POLICY SATISFIED.", "ACL MATCHED.", "PREFLIGHT PASSED."],
	blocked: ["PERMISSION DENIED.", "POLICY VIOLATION.", "PACKET DROPPED.", "CIRCUIT BREAKER TRIPPED."],
};
const guardGlib = (kind: string, id: string, glib?: string) => {
	if (glib && /^[A-Z][A-Z0-9' ,!?.:-]*$/.test(glib)) return /[.!?]$/.test(glib) ? glib : `${glib}.`;
	const l = GUARD_GLIBS[kind] ?? GUARD_GLIBS.asked;
	return l[[...id].reduce((a, c) => a + c.charCodeAt(0), 0) % l.length];
};
function styled(t: string, base: (s: string) => string, on = CAPS_ON, dropDot = false): string {
	const m = t.match(/^((?:[A-Z][A-Z0-9'&,!?.:-]*(?=\s|$)\s*)+)/);
	if (!m || m[1].trim().length < 3) return base(t);
	const caps = dropDot ? m[1].trimEnd().replace(/\.$/, "") : m[1].trimEnd();
	const trail = m[1].slice(m[1].trimEnd().length);
	const rest = t.slice(m[1].length);
	return on + caps + CAPS_OFF + trail + (rest ? base(rest) : "");
}

/** Fit `s` into `max` columns from the left only (a stopgap until the AI intent arrives). */
function cut(s: string, max: number): string {
	if (max <= 0) return "";
	return s.length <= max ? s : s.slice(0, max - 1) + "…";
}


// ---- AI intents: a cheap model writes the few-word goal shown on each row ---------------------
// Falls back to the plain-text gist until (or unless) the intent arrives. Intents are cached on
// disk so resumed sessions don't pay again.
const AI_MODEL: [string, string] = ["opencode-go", "deepseek-v4.1-flash"]; // alt: ["opencode-go", "glm-5.3-flash"]
const CACHE_FILE = join(homedir(), ".pi/agent/collapse-labels.json");
const LEDGER = join(homedir(), ".pi/agent/go-bg-usage.jsonl"); // shared with quota.ts
/** The model cannot pick a tone at random (it settles on one theme), so the code draws one per label. */
const TONES = [
	"systems: a term from kernel, operating system or process internals",
	"networking: a term from protocols or signalling",
	"computer science: a term from algorithms, data structures or compilers",
	"electronics and signals: a term from circuits, signal processing or instrumentation",
	"scientific jargon: a term from physics, chemistry, biology or lab practice that fits the work",
	"engineering operations: a term from control theory, reliability engineering or telemetry",
	"dry-funny: a deadpan engineer's joke that fits what the call does",
];
const pickTone = () => TONES[Math.floor(Math.random() * TONES.length)];
const GLIB_RULES =
	"The glib comes first: ALL CAPITALS, ending in a full stop, ONE word in most labels, or a tight phrase of two or three words; never a sentence. " +
	"Each request names the tone to use; never name the tone itself. " +
	"The glib must suit what the call does (a flourish on the work, not a random remark) without repeating the statement's words. The whole label stays short: glib at most 3 words, statement at most 8 words. ";
const SYSTEM =
	"You write ultra-short activity-log labels for a coding agent. Reply with ONLY the label: a glib, then a plain lower-case 3 to 8 word statement of exactly what the call does. " +
	GLIB_RULES +
	"Shape: 'GLIB. checking disk usage on nimbus'. No quotes, no markdown.";
const THINK_SYSTEM =
	"You write ultra-short activity-log labels for a coding agent's private reasoning, in the same shape as its tool-call labels. " +
	"Reply with ONLY the label: a glib, then a plain 4 to 10 word statement of exactly what is being decided, checked or planned, with conversational deletion " +
	"(no subjects, articles or auxiliaries: 'choosing between overlay and inline expansion'). Name the concrete thing. " +
	GLIB_RULES +
	"Never use 'I', 'you' or 'the agent'. Shape: 'GLIB. choosing between overlay and inline expansion'. No quotes, no markdown.";
const KIND_HINT: Record<string, string> = {
	think: "Label what the agent is working out or deciding, from its private reasoning:\n\n",
	tool: "Label what this tool call is for, from its name and arguments:\n\n",
};
const labelCache = new Map<string, string>();
/** The last glibs handed out, newest last: listed in each request as words not to reuse. */
const recentGlibs: string[] = [];
const RECENT_MAX = 40;
const CACHE_MAX = 10_000; // ~1 MB on disk
const glibOf = (label: string) => /^((?:[A-Z][A-Z0-9\'&,!?-]*\.?\s+)+?)(?=[^A-Z]|$)/.exec(label + " ")?.[1]?.trim().replace(/\.$/, "") ?? "";
const avoidNote = () => (recentGlibs.length ? `\n\nDo not use these glibs or close variants, they were used recently: ${recentGlibs.join(", ")}.` : "");
try {
	if (existsSync(CACHE_FILE)) for (const [k, v] of Object.entries(JSON.parse(readFileSync(CACHE_FILE, "utf8")))) labelCache.set(k, String(v));
} catch {}
let saveTimer: any;
const saveCache = () => {
	clearTimeout(saveTimer);
	saveTimer = setTimeout(() => {
		try {
			// Several pi processes share the file: merge what the others saved, or each save drops their
			// labels and their rows are paid for again after the next /reload.
			let disk: Record<string, string> = {};
			try { disk = JSON.parse(readFileSync(CACHE_FILE, "utf8")); } catch {}
			for (const [k, v] of Object.entries(disk)) if (!labelCache.has(k)) labelCache.set(k, String(v));
			const all = [...labelCache.entries()].slice(-CACHE_MAX);
			const tmp = `${CACHE_FILE}.${process.pid}.tmp`;
			writeFileSync(tmp, JSON.stringify(Object.fromEntries(all)), { mode: 0o600 });
			renameSync(tmp, CACHE_FILE);
		} catch {}
	}, 2000);
};

/** Very short gist of a thinking block: its **title** if it has one, else its first sentence. */
function thinkingGist(text: string): string {
	const lines = text.split("\n").map((l: string) => l.trim()).filter(Boolean);
	if (!lines.length) return "";
	const title = lines[0].match(/^\*\*(.+?)\*\*$/);
	let g = title ? title[1] : lines[0].split(/(?<=[.!?:])\s/)[0];
	g = g.replace(/[*_`#>]+/g, "").replace(/\s+/g, " ").trim();
	return terse(g);
}

/** Shortened conversational style for the raw stand-in: "I'm confirming the build" -> "Confirming the build",
 *  "Let me check the logs" -> "Checking the logs", "Okay, so the user wants X" -> "User wants X". */
function terse(g: string): string {
	let t = g.replace(/^((okay|ok|alright|so|now|hmm+|right|good|great|well|first|next|then)\b[,.:!]?\s+)+/i, "");
	const toIng = /^(let me|let's|i need to|i'll need to|i should|i must|i want to|i'll|i will|i'm going to|i am going to|i have to|we need to|we should|i can|i could)\s+(?:now\s+|also\s+|just\s+|first\s+)*([a-z]+)\b/i.exec(t);
	if (toIng) t = ing(toIng[2]) + t.slice(toIng[0].length);
	else t = t.replace(/^(i'm|i am|i've|i have|we're|we are|i was|i)\s+(?:now\s+|also\s+|just\s+|still\s+)*/i, "");
	t = t.replace(/^the user\b/i, "User").replace(/^(it|this|that) (is|seems|looks)\s+/i, "");
	return t ? t[0].toUpperCase() + t.slice(1) : g;
}
function ing(v: string): string {
	const w = v.toLowerCase();
	if (w.endsWith("ing")) return w;
	if (/^(run|set|get|put|stop|plan|cut|dig|hit|map|ship|skip|swap|tap|grab)$/.test(w)) return w + w.slice(-1) + "ing";
	if (/ie$/.test(w)) return w.slice(0, -2) + "ying";
	if (/[^aeiou]e$/.test(w) && !/(ee|ye|oe)$/.test(w)) return w.slice(0, -1) + "ing";
	return w + "ing";
}

/** guard.ts blocks come back as "Guard: <reason>. <advice to the agent>": keep the reason, drop the advice. */
function guardSummary(text: string): string | undefined {
	const m = oneLine(text).match(/^Guard: (.+?)(?:\.\s+(?:Ask the user|Don't work around|Don't retry)\b.*)?$/);
	if (!m) return undefined;
	return m[1].replace(/\s*\(no UI to confirm\)$/, "").replace(/: declined by user$/, " (declined by you)").slice(0, 160);
}

const resultText = (result: any): string =>
	(result?.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");

export default function (pi: ExtensionAPI) {
	let collapsed = true;

	// Every "Thinking..." block gets its own row, because the calls after it are its result:
	//   ▸ Thinking... planning the redeploy of the app container
	// Done on the chat container's render, not by editing pi's children, so pi's own bookkeeping
	// is untouched; every line we drop is mirrored in mouse handling.
	// pi's prototypes outlive /reload: keep the pristine methods once and re-patch from them.
	const G = globalThis as any;
	G.__collapseOn = collapsed;
	const tproto: any = ToolExecutionComponent.prototype;
	const aproto: any = AssistantMessageComponent.prototype;
	const ContainerProto: any = Object.getPrototypeOf(tproto); // pi-tui's Container, same instance pi uses
	// Undo patches from earlier versions of this extension.
	if (tproto.__collapseOrigRender) tproto.render = tproto.__collapseOrigRender;
	if (tproto.__collapseOrigMouse) tproto.handleMouse = tproto.__collapseOrigMouse;
	if (aproto.__collapseOrigRender) aproto.render = aproto.__collapseOrigRender;
	if (aproto.__collapseOrigUpdate) aproto.updateContent = aproto.__collapseOrigUpdate;

	let lastCtx: any;
	let lastTheme: any;
	for (const ev of ["session_start", "turn_start", "message_end"]) pi.on(ev as any, (_e: any, ctx: any) => { lastCtx = ctx; });


	// ---- AI intent requests (max 3 at once, newest first) ----------------------------------------
	let aiOn = true;
	let aiFails = 0;
	let lastInvalidate: (() => void) | undefined;
	const pending = new Set<string>();
	const queue: { key: string; kind: string; text: string; done?: () => void }[] = [];
	let running = 0;
	const pump = () => {
		while (running < 3 && queue.length) {
			const job = queue.pop()!;
			running++;
			void (async () => {
				try {
					const reg = lastCtx?.modelRegistry;
					const found = reg?.find(AI_MODEL[0], AI_MODEL[1]);
					if (!found) throw new Error("no model");
					// Thinking off. pi-ai only sends thinking:{type:"disabled"} when thinkingLevelMap.off
					// isn't null, and the catalog has off:null for deepseek-v4.1-flash, so without this
					// nothing is sent, DeepSeek thinks by default and runs out of maxTokens ("empty (length)").
					const model = { ...found, thinkingLevelMap: { ...(found.thinkingLevelMap ?? {}), off: "off" } };
					const msg = await reg.streamSimple(
						model,
						{ systemPrompt: job.kind === "think" ? THINK_SYSTEM : SYSTEM, messages: [{ role: "user", content: [{ type: "text", text: KIND_HINT[job.kind] + job.text + `\n\nTone for the glib: ${pickTone()}.` + avoidNote() }], timestamp: Date.now() }] },
						// No `reasoning` option + the off override above = thinking disabled. Headroom stays in case it thinks anyway.
						// sessionId routes the request (Go wants x-opencode-session).
						{
							maxTokens: 300,
							temperature: 1.2, // varied glibs: the same kind of call should not always get the same word
							signal: AbortSignal.timeout(20_000),
							sessionId: lastCtx?.sessionManager?.getSessionId?.(),
						},
					).result();
					const out = (msg.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join(" ");
					const cap = job.kind === "think" ? 140 : 120; // a runaway label is cut at a word, not mid-word
					const raw = oneLine(job.kind === "think" ? out : (out.split("\n").find((l: string) => l.trim()) ?? "")).replace(/^["'`]+|["'`.]+$/g, "");
					const label = raw.length <= cap ? raw : raw.slice(0, cap).replace(/\s+\S*$/, "");
					// A reply about the request ("Your message got cut off... could you send...") is not a label.
					if (/\?$|^(your message|could you|please|sorry|i can't|i cannot)\b/i.test(label)) throw new Error(`not a label: ${label.slice(0, 60)}`);
					if (!label || msg.stopReason === "error") throw new Error(`empty (${msg.stopReason ?? "no text"}${msg.errorMessage ? `: ${msg.errorMessage}` : ""})`);
					labelCache.set(job.key, label);
					{ const g = glibOf(label); if (g) { recentGlibs.push(g); if (recentGlibs.length > RECENT_MAX) recentGlibs.shift(); } }
					// What the label cost: pi's own session stats (footer, /session) plus the
					// shared background ledger behind /quota's Go plan estimate.
					try {
						const u: any = (msg as any).usage ?? {};
						const kind = job.kind === "think" ? "label.think" : "label.tool";
						const usage = {
							input: u.input ?? 0,
							output: u.output ?? 0,
							cacheRead: u.cacheRead ?? 0,
							cacheWrite: u.cacheWrite ?? 0,
							totalTokens: u.totalTokens ?? 0,
							cost: u.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						};
						pi.appendUsage({ kind, provider: AI_MODEL[0], model: AI_MODEL[1], usage, note: "collapse" });
						appendFileSync(
							LEDGER,
							JSON.stringify({ ts: Date.now(), kind, provider: AI_MODEL[0], model: AI_MODEL[1], tin: usage.input, tout: usage.output, tcr: usage.cacheRead, tcw: usage.cacheWrite, cost: usage.cost.total }) + "\n",
							{ mode: 0o600 },
						);
					} catch {}
					aiFails = 0;
					saveCache();
					job.done?.();
					lastInvalidate?.();
				} catch (err) {
					// Keep the last failure where it can be seen; five in a row turn the labeler off.
					try {
						writeFileSync(join(homedir(), ".pi/agent/collapse-labels.err.log"), `${new Date().toISOString()} ${job.kind} ${String((err as any)?.message ?? err)}\n`);
					} catch {}
					// A stale ctx after /reload or a session switch is not provider trouble.
					if (!/ctx is stale/.test(String((err as any)?.message ?? err)) && ++aiFails >= 5) aiOn = false; // provider trouble: stop asking until /collapse ai on
				} finally {
					pending.delete(job.key);
					running--;
					pump();
				}
			})();
		}
	};
	/** The cached AI intent for `text`, or undefined (and a request is queued, `done` on arrival). */
	const aiIntent = (kind: string, text: string, done?: () => void): string | undefined => {
		const clean = text.trim().slice(0, 1200);
		// Even short calls want an intent: "pwd" reads as "showing the working directory".
		if (!aiOn || clean.length < 4) return undefined;
		const key = createHash("sha1").update(kind + (kind === "think" ? "\0short1" : "\0plain6") + "\0" + clean).digest("hex").slice(0, 20);
		const hit = labelCache.get(key);
		if (hit) return hit;
		if (!pending.has(key) && queue.length < 60) {
			pending.add(key);
			queue.push({ key, kind, text: clean, done });
			queueMicrotask(pump);
		}
		return undefined;
	};

	const isTool = (c: any): boolean => c instanceof ToolExecutionComponent;
	const isAsst = (c: any): boolean => c instanceof AssistantMessageComponent;
	const hasText = (c: any) => (c.lastMessage?.content ?? []).some((b: any) => b.type === "text" && b.text?.trim());
	const hasCalls = (c: any) => (c.lastMessage?.content ?? []).some((b: any) => b.type === "toolCall");

	/** A failed attempt (mid-turn retry, rate limit…) is one dim row, not a red block; identical ones in a row
	 *  collapse to nothing (pi retries the same request). The router says what it is doing about it. */
	const errorRows = new WeakMap<any, any>();
	const errorGist = (c: any) => oneLine(String(c.lastMessage?.errorMessage ?? "request failed")).slice(0, 110);
	const errorRow = (c: any) => {
		let w = errorRows.get(c);
		if (!w) {
			const line = () => {
				const th = lastTheme;
				return "  " + (th ? th.fg("dim", `↳ ${errorGist(c)}`) : `↳ ${errorGist(c)}`);
			};
			w = { c, render: () => [line()], invalidate() {} };
			errorRows.set(c, w);
		}
		return w;
	};

	/** Assistant messages with thinking: pi hides each thinking run behind its "hidden thinking" label; the label is an
	 *  invisible marker here, and each marker line becomes one row in the tool-row format (▸ think GLIB. summary),
	 *  so a mixed message reads: rows, text, rows. Clicking a row opens that run in full in the window (openThinking).
	 *  Thinking-only messages lose pi's leading blank line, like tool rows. */
	const MARK = "\u2063\u2063think\u2063\u2063";
	const hasThinking = (c: any) => (c.lastMessage?.content ?? []).some((b: any) => b.type === "thinking" && b.thinking?.trim());
	/** pi's thinking runs: consecutive thinking blocks, blank ones dropped, empty runs not counted. */
	const thinkingRuns = (msg: any): string[] => {
		const runs: string[] = [], content = msg?.content ?? [];
		for (let i = 0; i < content.length; i++) {
			if (content[i].type !== "thinking") continue;
			const parts: string[] = [];
			for (; i < content.length && content[i].type === "thinking"; i++) if (content[i].thinking?.trim()) parts.push(content[i].thinking.trim());
			i--;
			if (parts.length) runs.push(parts.join("\n\n"));
		}
		return runs;
	};
	const thinkLine = (c: any, text: string, width: number): string => {
		const th = lastTheme, fg = (col: string, t: string) => (th ? th.fg(col, t) : t);
		// A run is finished once a later block has started or the agent is idle. (stopReason is set on
		// partial messages too, so testing it labelled every streamed chunk of the thinking: new text each time.)
		const content = c.lastMessage?.content ?? [];
		const runs = thinkingRuns(c.lastMessage);
		let idle = true;
		try { idle = lastCtx?.isIdle?.() ?? true; } catch {}
		const done = content[content.length - 1]?.type !== "thinking" || text !== runs[runs.length - 1] || idle;
		// While it streams the first sentence shows live; once done the AI label replaces it.
		const intent = done ? aiIntent("think", text, () => { c.invalidate?.(); lastInvalidate?.(); }) : undefined;
		const h = `${fg("dim", "▸")} `;
		// A label that is only the capitalised aside gets the block's own gist after it.
		// (its first dozen words: the first sentence can be as short as "The user asks:").
		const label = intent && !/[a-z]{3}/.test(intent) ? `${intent.replace(/\.?$/, ".")} ${oneLine(text).split(" ").slice(0, 12).join(" ")}` : intent;
		const t = cut(label ?? thinkingGist(text), width - 2 - visibleWidth(h));
		return "  " + h + (intent ? styled(t, (x) => fg("dim", x), CAPS_ON, true) : fg("dim", t));
	};
	const asstRows = new WeakMap<any, any>();
	const asstRow = (c: any) => {
		let w = asstRows.get(c);
		if (!w) {
			w = {
				c,
				trimmed: false,
				render(width: number) {
					if (!c.__collapseMarked) {
						c.__collapseMarked = true;
						c.setHiddenThinkingLabel(MARK);
						c.setHideThinkingBlock(true);
					}
					const runs = thinkingRuns(c.lastMessage), ov: Map<number, boolean> | undefined = c.thinkingVisibilityOverrides;
					const folded = runs.map((_, i) => i).filter((i) => ov?.get(i) ?? true);
					let k = 0;
					const rows = new Map<number, number>(); // line -> thinking run
					const out = (c.render(width) as string[]).map((l, y) => {
						if (!l.includes(MARK)) return l;
						const run = folded[k++] ?? 0;
						rows.set(y, run);
						return thinkLine(c, runs[run] ?? "", width);
					});
					this.trimmed = !hasText(c) && out.length > 0 && visibleWidth(out[0]) === 0;
					this.rows = rows;
					return this.trimmed ? out.slice(1) : out;
				},
				handleMouse(event: any) {
					const ev = this.trimmed ? { ...event, y: event.y + 1, height: event.height + 1 } : event;
					const run = this.rows?.get(ev.y);
					// A click on a thinking row opens it in the window, like a tool row.
					if (run != null && event.type === "click" && event.button === "left" && openThinking(c, run)) return { handled: true };
					return c.handleMouse?.(ev);
				},
				invalidate() {
					c.invalidate?.();
				},
			};
			asstRows.set(c, w);
		}
		return w;
	};

	/** The window a clicked row opens in (tool or thinking): the row on top (the same line as in the chat), then the
	 *  full call and output, or the full thinking. esc, q, or a click anywhere (in the window or outside it) closes; arrows, page keys, home/end and
	 *  the wheel scroll. The body is taken from the tool component once per width (and again while it runs). */
	let modalOpen = false;
	const strip = (ls: readonly string[]) => { const a = [...ls]; while (a.length && !visibleWidth(a[0])) a.shift(); while (a.length && !visibleWidth(a[a.length - 1])) a.pop(); return a; };
	/** A tool row: its folded lines on top, then the component rendered expanded. */
	const openModal = (c: any): boolean =>
		openWindow((w) => {
			const head = strip(c.render(w)).map((l: string) => l.replace(/^ {2}/, ""));
			c.setExpanded(true);
			let body: string[];
			try { body = strip(c.render(w)); } finally { c.setExpanded(false); }
			c.render(w);
			return { head, body };
		}, () => !!c.isPartial);
	/** A thinking row: the row on top, then that run of thinking in full (pi's thinking style). */
	const openThinking = (c: any, run: number): boolean =>
		openWindow((w) => {
			const text = thinkingRuns(c.lastMessage)[run] ?? "";
			const th = lastTheme;
			const md = new Markdown(text, 0, 0, getMarkdownTheme(), { color: (t: string) => (th ? th.fg("thinkingText", t) : t), italic: true });
			return { head: [thinkLine(c, text, w + 2).replace(/^ {2}/, "")], body: strip(md.render(w)) };
		}, () => c.lastMessage?.stopReason == null);
	const openWindow = (snap: (w: number) => { head: string[]; body: string[] }, live: () => boolean): boolean => {
		const ui = lastCtx?.ui;
		if (modalOpen || typeof ui?.custom !== "function") return false;
		modalOpen = true;
		(globalThis as any).__piSound?.("expand");
		void ui.custom((tui: any, theme: any, _kb: any, done: (v?: unknown) => void) => {
			let top = 0, cacheW = -1, cache = { head: [] as string[], body: [] as string[] }, lastH = 10, at = 0;
			// While open, the window owns the mouse: events outside it don't reach the chat (so a click on another
			// row doesn't unfold it), and a click outside closes the window. Restored on close.
			const origDispatch = typeof tui.dispatchMouseToOverlay === "function" ? tui.dispatchMouseToOverlay : undefined;
			let closed = false;
			const close = () => {
				if (closed) return;
				closed = true;
				if (origDispatch) tui.dispatchMouseToOverlay = origDispatch;
				modalOpen = false;
				(globalThis as any).__piSound?.("close");
				done();
			};
			// pi needs a component behind every handled result (presses make it the target of the release and click).
			const blocker = {
				render: () => [] as string[],
				invalidate() {},
				handleMouse(e: any) {
					if (e?.type === "click") close();
					return { handled: true };
				},
			};
			if (origDispatch)
				tui.dispatchMouseToOverlay = function (this: any, ev: any) {
					const r = origDispatch.call(this, ev);
					if (r?.hit || ev?.type === "move") return r;
					if (ev?.type === "click") close();
					const target = { component: blocker, originX: 0, originY: 0, width: tui.terminal?.columns ?? 1, height: tui.terminal?.rows ?? 1 };
					return { hit: true, result: { handled: true, target } };
				};
			const b = (t: string) => theme.fg("borderAccent", t);
			const page = () => Math.max(1, lastH - 1);
			const scroll = (n: number) => { top = Math.max(0, Math.min(top + n, Math.max(0, cache.body.length - lastH))); tui.requestRender(); };
			return {
				render(width: number): string[] {
					const inner = Math.max(10, width - 4);
					if (inner !== cacheW || (live() && Date.now() - at > 500)) { cache = snap(inner); cacheW = inner; at = Date.now(); }
					const rows = tui.terminal?.rows ?? 40, chrome = 4 + cache.head.length;
					lastH = Math.max(3, Math.min(cache.body.length, Math.floor(rows * 0.9) - chrome));
					top = Math.min(top, Math.max(0, cache.body.length - lastH));
					const pad = (l: string, w: number) => { const t = truncateToWidth(l, w); return t + " ".repeat(Math.max(0, w - visibleWidth(t))); };
					const line = (l: string) => b("│ ") + pad(l, inner) + b(" │");
					const out = [b(`╭${"─".repeat(width - 2)}╮`)];
					cache.head.forEach((h, i) => out.push(i ? line(h) : b("│ ") + pad(h, inner - 2) + theme.fg("error", " ✕") + b(" │")));
					out.push(b(`├${"─".repeat(width - 2)}┤`));
					for (let i = 0; i < lastH; i++) out.push(line(cache.body[top + i] ?? ""));
					const more = cache.body.length > lastH ? ` ${top + 1}-${top + lastH} of ${cache.body.length} · ↑↓ pgup pgdn ·` : "";
					const hint = more ? `${more.replace(/ ·$/, "")} ` : "";
					out.push(b("╰") + theme.fg("dim", truncateToWidth(hint, width - 4)) + b("─".repeat(Math.max(0, width - 2 - visibleWidth(truncateToWidth(hint, width - 4))))) + b("╯"));
					return out;
				},
				handleInput(data: string) {
					if (matchesKey(data, "escape") || data === "q") return close();
					if (matchesKey(data, "up")) scroll(-1);
					else if (matchesKey(data, "down")) scroll(1);
					else if (matchesKey(data, "pageUp")) scroll(-page());
					else if (matchesKey(data, "pageDown") || data === " ") scroll(page());
					else if (matchesKey(data, "home")) scroll(-1e9);
					else if (matchesKey(data, "end")) scroll(1e9);
				},
				handleMouse(event: any) {
					if (event.type === "wheel") { scroll(event.wheelDelta ?? 0); return { handled: true }; }
					// A single left click anywhere in the window closes it (a drag to select text is not a click).
					if (event.type === "click" && event.button === "left") { close(); return { handled: true }; }
					return { handled: true, render: false };
				},
				invalidate() { cacheW = -1; },
			};
		}, { overlay: true, overlayOptions: { width: "92%", maxHeight: "92%", anchor: "center" } })
			.catch(() => {})
			.finally(() => { modalOpen = false; });
		return true;
	};

	/** A tool row without pi's leading blank line while it is folded; clicks shift with it. */
	const toolRows = new WeakMap<any, any>();
	const toolRow = (c: any) => {
		let w = toolRows.get(c);
		if (!w) {
			w = {
				c,
				trimmed: false,
				render(width: number) {
					const lines: string[] = this.c.render(width);
					this.trimmed = !!G.__collapseOn && !this.c.expanded && lines.length > 0 && visibleWidth(lines[0]) === 0;
					return this.trimmed ? lines.slice(1) : lines;
				},
				handleMouse(event: any) {
					// A click on a folded row opens it in a window instead of unfolding it in place.
					if (event.type === "click" && event.button === "left" && G.__collapseOn && collapsed && !this.c.expanded && openModal(this.c)) return { handled: true };
					const wasOpen = !!this.c.expanded;
					const r = this.c.handleMouse?.(this.trimmed ? { ...event, y: event.y + 1, height: event.height + 1 } : event);
					if (event.type === "click" && !!this.c.expanded !== wasOpen) (globalThis as any).__piSound?.(this.c.expanded ? "expand" : "fold");
					return r;
				},
				invalidate() {
					this.c.invalidate?.();
				},
			};
			toolRows.set(c, w);
		}
		return w;
	};

	/** The chat's children with every thinking-only message replaced by its intent row
	 *  and every tool row stripped of its leading blank line. */
	G.__collapseVirtual = (children: any[]): any[] => {
		if (!G.__collapseOn) {
			// Off: give messages back pi's own thinking display.
			for (const c of children) if (c.__collapseMarked) { c.__collapseMarked = false; c.setHiddenThinkingLabel("Thinking..."); c.setHideThinkingBlock(false); }
			return children;
		}
		const out: any[] = [];
		let lastErr = "";
		for (const c of children) {
			if (FOLD_THINKING && isAsst(c) && hasThinking(c)) {
				out.push(asstRow(c));
				continue;
			}
			if (G.__collapseOn && isAsst(c) && !hasText(c) && !hasThinking(c) && (c.lastMessage?.stopReason === "error" || (c.lastMessage?.stopReason === "aborted" && !hasCalls(c)))) {
				const gist = errorGist(c);
				out.push(gist === lastErr ? { render: () => [] as string[], invalidate() {} } : errorRow(c));
				lastErr = gist;
				continue;
			}
			lastErr = "";
			out.push(isTool(c) ? toolRow(c) : c);
		}
		return out;
	};

	// Find the chat container: the Container pi adds message and tool components to.
	ContainerProto.__collapseOrigAdd ??= ContainerProto.addChild;
	ContainerProto.addChild = function (this: any, child: any) {
		if (!this.__collapseVirt && (isTool(child) || isAsst(child))) {
			const chat = this;
			const virt = new Container();
			chat.__collapseVirt = virt;
			chat.render = function (width: number) {
				virt.children = G.__collapseVirtual ? G.__collapseVirtual(chat.children) : chat.children;
				return virt.render(width);
			};
			chat.handleMouse = function (event: any) {
				return virt.handleMouse(event);
			};
		}
		return ContainerProto.__collapseOrigAdd.call(this, child);
	};

	const boxed = (inner: any, theme: any, ctx: any) => {
		const bg = ctx.isPartial ? "toolPendingBg" : ctx.isError ? "toolErrorBg" : "toolSuccessBg";
		const box = new Box(ctx.outputPad ?? 1, 0, (t: string) => theme.bg(bg, t));
		box.addChild(inner);
		return box;
	};

	// guard.ts emits this when a flagged call went ahead: the user allowed it, or its reviewer cleared it
	// (blocks show up as the error result). what/why are its one-line summary.
	const guardAsked = new Map<string, { what: string; why: string; glib: string; decision: string }>();
	pi.events.on("guard:decision", (d: any) => {
		if (!d?.toolCallId) return;
		guardAsked.set(d.toolCallId, { what: String(d.what ?? ""), why: String(d.why ?? ""), glib: String(d.glib ?? ""), decision: String(d.decision ?? "") });
		if (guardAsked.size > 200) guardAsked.delete(guardAsked.keys().next().value!);
	});

	pi.registerToolRenderer((toolName, next) => {
		if (EXEMPT.has(toolName)) return next();
		const base = next();
		const hide = (ctx: any) => collapsed && !ctx.expanded;
		// pi's own renderers reuse ctx.lastComponent and expect their own previous return value, not our
		// Box/one-line wrapper (bash calls .setText on it and throws -> pi's fallback layout, every other redraw).
		const inner_ = (ctx: any, slot: string, fn: (c: any) => any) => {
			const st = ctx.state ?? (ctx.state = {});
			const key = "__collapseInner_" + slot;
			const out = fn({ ...ctx, lastComponent: st[key] });
			st[key] = out;
			return out;
		};

		return {
			renderShell: "self",

			renderCall(args: any, theme: any, ctx: any) {
				lastTheme = theme;
				if (hide(ctx)) {
					// One line, like the "Thinking..." fold: ▸ ✓ name  intent  · time. Click it (or ctrl+o) to open.
					const state = ctx.isPartial ? theme.fg("warning", "●") : ctx.isError ? theme.fg("error", "✗") : theme.fg("success", "✓");
					const time = ctx.durationMs != null ? theme.fg("dim", ` ${fmtDur(ctx.durationMs)} ·`) : "";
					const skill = skillOf(toolName, args);
					const head = `${theme.fg("dim", "▸")} ${state} ${skill ? SKILL_COLOR("skill") : theme.fg("toolTitle", label(toolName))}${time} `;
					lastInvalidate = ctx.invalidate;
					const raw = skill ?? argSummary(args);
					// The AI intent when there is one; meanwhile (or for a short call) the plain gist.
					return {
						render(width: number) {
							// Only once the arguments have finished streaming: every streamed chunk is new text (a new cache
							// key), and asking on each one paid for dozens of labels per call that were never shown.
							const settled = ctx.argsComplete || ctx.executionStarted || !ctx.isPartial;
							const intent = !skill && settled ? aiIntent("tool", `${label(toolName)}: ${String(args?.command ?? args?.code ?? raw)}`, ctx.invalidate) : undefined;
							// Once the call is done and its summary is in, the "✓" and time hide, the tool name stays (it shows when expanded).
							const h = intent && !ctx.isPartial ? `${theme.fg("dim", "▸")} ${theme.fg("toolTitle", label(toolName))} ` : head;
							const text = cut(intent ?? raw, width - 2 - visibleWidth(h));
							const g = guardAsked.get(ctx.toolCallId)?.decision;
							const caps = g ? (/^(blocked|declined)$/.test(g) ? GUARD_ROW_BLOCKED : GUARD_ROW_CAPS) : capsFor(toolName, !!skill);
							return ["  " + h + (intent ? styled(text, (t) => theme.fg("dim", t), caps, true) : skill ? skillRow(text, (t) => theme.fg("dim", t)) : theme.fg("dim", text))];
						},
						invalidate() {},
					};
				}
				const inner = base?.renderCall
					? inner_(ctx, "call", (c: any) => base.renderCall!(args, theme, c))
					: new Text(`${theme.fg("toolTitle", theme.bold(toolName))} ${theme.fg("dim", argSummary(args))}`, 0, 0);
				return boxed(inner, theme, ctx);
			},

			renderResult(result: any, options: any, theme: any, ctx: any) {
				if (hide(ctx)) {
					if (ctx.isError && !ctx.isPartial) {
						const raw = resultText(result);
						const guard = guardSummary(raw);
						if (guard) {
							const g = guardAsked.get(ctx.toolCallId), red = (t: string) => theme.fg("error", t);
							return new Text(red("  ↳ ") + styled(`${guardGlib("blocked", ctx.toolCallId, g?.glib)} `, red, "\x1b[1;38;5;196m") + red(`GUARD BLOCKED: ${guard}`), 1, 0);
						}
						const msg = oneLine(raw).slice(0, 160);
						return new Text(theme.fg("error", `  ↳ ${msg || "failed"}`), 1, 0);
					}
					const asked = guardAsked.get(ctx.toolCallId);
					if (asked) {
						const what = oneLine(asked.what).replace(/\.$/, "").slice(0, 120), why = oneLine(asked.why).replace(/\.$/, "").slice(0, 120);
						const text = why ? `${what} · ${why}` : what;
						// Cleared by the guard's reviewer: quiet, but visible.
						if (asked.decision === "reviewed") {
							const dim = (t: string) => theme.fg("dim", t);
							return new Text(dim("  ↳ ") + styled(`${guardGlib("reviewed", ctx.toolCallId, asked.glib)} `, dim, "\x1b[2;38;5;208m") + dim(`guard cleared: ${text}`), 1, 0);
						}
						const how = asked.decision === "allowed-session" ? "you allowed it for the session" : "you allowed it once";
						return new Text(GUARD_TEXT("  ↳ ") + styled(`${guardGlib("asked", ctx.toolCallId, asked.glib)} `, GUARD_TEXT, GUARD_CAPS) + GUARD_TEXT(`${text} · ${how}`), 1, 0);
					}
					return new Container();
				}
				const inner = base?.renderResult
					? inner_(ctx, "result", (c: any) => base.renderResult!(result, options, theme, c))
					: new Text(theme.fg("toolOutput", resultText(result).split("\n").slice(0, options.expanded ? 400 : 10).join("\n")), 0, 0);
				return boxed(inner, theme, ctx);
			},
		};
	});

	pi.registerCommand("collapse", {
		description: "Hide tool calls in the main thread (/collapse [on|off|ai on|ai off]); ctrl+o expands them",
		handler: async (args, ctx) => {
			const a = args.trim();
			if (a === "ai" || a === "ai on" || a === "ai off") {
				aiOn = a !== "ai off";
				aiFails = 0;
				ctx.ui.notify(`AI labels ${aiOn ? "on" : "off"} (${AI_MODEL.join("/")}).`, "info");
				return;
			}
			collapsed = a === "on" ? true : a === "off" ? false : !collapsed;
			(globalThis as any).__collapseOn = collapsed;
			ctx.ui.notify(`Tool calls ${collapsed ? "collapsed (ctrl+o to expand)" : "shown"}. Applies to new calls; ctrl+o refreshes old ones.`, "info");
		},
	});
}
