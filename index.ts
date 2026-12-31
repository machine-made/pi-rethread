/**
 * pi-rethread — end this session cleanly and continue in a new one.
 *
 *   /rethread [goal]     wait (only if the agent is busy), then:
 *                        pack:   the agent tidies up, writes a letter to the next session and a ledger entry
 *                        move:   the ledger is appended, a new session opens with the letter
 *                        unpack: the new agent restates goal, first action, main risk, then starts
 *   /rethread --summary  skip the agent (it is stuck): a side model call writes the letter and the entry
 *   /rethread --cancel   abort a rethread in progress
 *   /ledger              show the ledger path and entry count
 *
 * Automatic: after a run settles at or above --rethread-auto-percent of the context window, or when
 * Pi would auto-compact, /rethread starts by itself (once per session; never loops).
 *
 * The session switch uses Pi's documented API (ctx.newSession + withSession), as in Pi's
 * examples/extensions/handoff.ts.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { type Message, StringEnum, uuidv7 } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
  BorderedLoader,
  convertToLlm,
  serializeConversation,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  appendEntry,
  entryLedger,
  fill,
  goalLine,
  type Handoff,
  headingsList,
  isUnpack,
  loadTemplate,
  looksLikeLedger,
  LETTER_SHAPE,
  parseArgs,
  parseThreshold,
  readEntries,
  resolveLedgerPath,
  STATUSES,
  type Status,
  shownPath,
  splitSummary,
  TOOL_NAME,
  USAGE,
} from "./rethread.ts";

type Phase = "idle" | "wait" | "pack" | "move";

function entryToMessage(entry: SessionEntry): AgentMessage | undefined {
  if (entry.type === "message") return entry.message;
  if (entry.type === "compaction") {
    return {
      role: "compactionSummary",
      summary: entry.summary,
      tokensBefore: entry.tokensBefore,
      timestamp: new Date(entry.timestamp).getTime(),
    };
  }
  return undefined;
}

/** Messages of the active branch, respecting the last compaction (same rule as Pi's handoff.ts). */
function branchMessages(branch: SessionEntry[]): AgentMessage[] {
  let c = -1;
  for (let i = branch.length - 1; i >= 0; i--) {
    if (branch[i].type === "compaction") {
      c = i;
      break;
    }
  }
  if (c < 0) return branch.map(entryToMessage).filter((m) => m !== undefined);
  const comp = branch[c];
  const firstKept =
    comp.type === "compaction"
      ? branch.findIndex((e) => e.id === comp.firstKeptEntryId)
      : -1;
  const kept = [
    comp,
    ...(firstKept >= 0 ? branch.slice(firstKept, c) : []),
    ...branch.slice(c + 1),
  ];
  return kept.map(entryToMessage).filter((m) => m !== undefined);
}

export default function rethread(pi: ExtensionAPI) {
  pi.registerFlag("rethread-ledger", {
    type: "string",
    description: "Ledger file (default .pi/ledger.md)",
  });
  pi.registerFlag("rethread-auto-percent", {
    type: "string",
    description: "Start /rethread at this context % (default 70; 0 = off)",
  });

  // Per-session state. Pi runs this factory again for each new session, so it starts fresh there.
  let phase: Phase = "idle";
  let goal = "";
  let saved: Omit<Handoff, "goal" | "source"> | undefined;
  let auto: "ready" | "pending" | "fired" | "off" = "ready";
  let unpackRun = false;

  const threshold = () => parseThreshold(pi.getFlag("rethread-auto-percent"));
  const ledgerFile = (cwd: string) =>
    resolveLedgerPath(cwd, pi.getFlag("rethread-ledger"));
  const previousLedger = (cwd: string) => {
    const last = readEntries(ledgerFile(cwd)).at(-1);
    return last ? entryLedger(last) : "";
  };

  const setTool = (on: boolean) => {
    const active = pi.getActiveTools().filter((t) => t !== TOOL_NAME);
    pi.setActiveTools(on ? [...active, TOOL_NAME] : active);
  };

  const reset = () => {
    phase = "idle";
    goal = "";
    saved = undefined;
    setTool(false);
  };

  pi.registerTool({
    name: TOOL_NAME,
    label: "Rethread: pack",
    description:
      "Save the handoff for the next session: a letter to the next agent, then the ledger entry. Only call this when a [rethread] message asks you to.",
    parameters: Type.Object({
      status: StringEnum(STATUSES, {
        description: "landed | partial | blocked",
      }),
      letter: Type.String({
        description: "Letter to the next session's agent. Written first.",
      }),
      entry: Type.String({
        description: "Self-contained ledger entry with the required headings.",
      }),
    }),
    defaultActive: false,
    execute(_id, params) {
      if (phase !== "pack") {
        return Promise.resolve({
          content: [
            {
              type: "text",
              text: "No rethread is in progress; nothing was saved.",
            },
          ],
          details: { saved: false },
        });
      }
      const problems: string[] = [];
      if (!params.letter.trim()) problems.push("letter is empty");
      if (!looksLikeLedger(params.entry))
        problems.push("entry is missing the required ### headings");
      if (problems.length) {
        return Promise.resolve({
          content: [
            {
              type: "text",
              text: `Not saved: ${problems.join("; ")}. Call ${TOOL_NAME} again.`,
            },
          ],
          details: { saved: false },
        });
      }
      saved = {
        status: params.status as Status,
        letter: params.letter,
        ledger: params.entry,
      };
      return Promise.resolve({
        content: [
          {
            type: "text",
            text: "Saved. Stop now: the next session starts when you finish.",
          },
        ],
        details: { saved: true },
      });
    },
  });

  /** Side model call: letter + entry from the transcript (used by --summary and as a fallback). */
  async function summarize(
    ctx: ExtensionCommandContext,
  ): Promise<{ letter: string; ledger: string } | null> {
    const messages = branchMessages(ctx.sessionManager.getBranch());
    if (messages.length === 0 || !ctx.model) return null;
    const prompt = [
      "## Previous ledger entry",
      previousLedger(ctx.cwd) || "(none)",
      "",
      "## Conversation",
      serializeConversation(convertToLlm(messages)),
      "",
      "## User's goal for the next session",
      goal || "(none given: continue the work)",
    ].join("\n");
    const system = fill(loadTemplate("summary", ctx.cwd), {
      headings: headingsList(),
      letter_shape: LETTER_SHAPE,
    });
    const run = async (signal?: AbortSignal) => {
      const user: Message = {
        role: "user",
        content: [{ type: "text", text: prompt }],
        timestamp: Date.now(),
      };
      const res = await ctx.modelRegistry.complete(
        ctx.model!,
        { systemPrompt: system, messages: [user] },
        { signal, cacheRetention: "none", sessionId: uuidv7() },
      );
      if (res.stopReason === "aborted" || res.stopReason === "error")
        return null;
      const text = res.content
        .filter((c): c is { type: "text"; text: string } => c.type === "text")
        .map((c) => c.text)
        .join("\n")
        .trim();
      return text ? splitSummary(text) : null;
    };
    if (ctx.mode !== "tui") return run(ctx.signal);
    return ctx.ui.custom((tui, theme, _kb, done) => {
      const loader = new BorderedLoader(tui, theme, "Writing the handoff...");
      loader.onAbort = () => done(null);
      run(loader.signal)
        .then(done)
        .catch((err) => {
          console.error("rethread: summary failed:", err);
          done(null);
        });
      return loader;
    });
  }

  /** Move: append the entry, open the new session, send the unpack message. Command context only. */
  async function move(ctx: ExtensionCommandContext): Promise<void> {
    phase = "move";
    setTool(false);
    let h: Handoff | undefined;
    if (saved) h = { ...saved, goal, source: "agent" };
    else {
      ctx.ui.notify(
        "rethread: the agent did not save a handoff; writing a summary instead",
        "warning",
      );
      const s = await summarize(ctx);
      if (s) h = { ...s, goal, status: "partial", source: "summary" };
    }
    if (!h) {
      ctx.ui.notify(
        "rethread: no handoff could be written; staying in this session",
        "error",
      );
      reset();
      return;
    }

    const file = ledgerFile(ctx.cwd);
    const oldSession = ctx.sessionManager.getSessionFile();
    const n = appendEntry(file, oldSession, h);
    const unpack = fill(loadTemplate("unpack", ctx.cwd), {
      ledger_path: shownPath(file, ctx.cwd),
      letter: h.letter.trim() || "(none)",
      goal_line: goalLine(h.goal, false),
      status: h.status,
      ledger: h.ledger.trim(),
    });
    reset();

    // Only plain data crosses the switch; ctx is stale afterwards.
    const result = await ctx.newSession({
      parentSession: oldSession,
      withSession: (next) => {
        next.ui.notify(
          `Ledger entry ${n} written; new session started`,
          "info",
        );
        // Not awaited: the run would hold the switch open until it ends.
        next
          .sendUserMessage(unpack)
          .catch((err) => console.error("rethread: unpack failed:", err));
        return Promise.resolve();
      },
    });
    if (result.cancelled)
      ctx.ui.notify(
        `Ledger entry ${n} written, but the new session was cancelled`,
        "warning",
      );
  }

  pi.registerCommand("rethread", {
    description:
      "End this session cleanly: pack a letter and an entry, move to a new session",
    handler: async (raw, ctx) => {
      const a = parseArgs(raw);
      if (a.cancel) {
        if (phase === "idle")
          ctx.ui.notify("rethread: nothing to cancel", "info");
        else {
          reset();
          ctx.ui.notify("rethread: cancelled", "info");
        }
        return;
      }
      if (a.move) {
        if (phase === "pack") await move(ctx);
        return;
      }
      if (phase !== "idle") {
        ctx.ui.notify(
          `rethread: already in progress (${phase}); /rethread --cancel to stop`,
          "warning",
        );
        return;
      }
      if (!ctx.model) {
        ctx.ui.notify("rethread: no model selected", "error");
        return;
      }
      if (branchMessages(ctx.sessionManager.getBranch()).length === 0) {
        ctx.ui.notify(
          `rethread: nothing to carry over yet. ${USAGE}`,
          "warning",
        );
        return;
      }
      goal = a.goal;
      if (a.summary) {
        await ctx.waitForIdle();
        await move(ctx);
        return;
      }
      if (ctx.isIdle()) {
        startPack(ctx);
        return;
      }
      phase = "wait";
      ctx.ui.notify(
        "rethread: letting the agent finish; do not send new instructions until the handoff is done",
        "info",
      );
    },
  });

  function startPack(ctx: ExtensionContext): void {
    phase = "pack";
    setTool(true);
    ctx.ui.notify("rethread: pack", "info");
    pi.sendUserMessage(
      fill(loadTemplate("pack", ctx.cwd), {
        tool: TOOL_NAME,
        headings: headingsList(),
        goal_line: goalLine(goal, true),
        previous: previousLedger(ctx.cwd) || "(none)",
        letter_shape: LETTER_SHAPE,
      }),
    );
  }

  pi.registerCommand("ledger", {
    description: "Show the ledger file and its number of entries",
    handler: (_args, ctx) => {
      const file = ledgerFile(ctx.cwd);
      const n = readEntries(file).length;
      ctx.ui.notify(
        n ? `Ledger: ${file} (${n} entries)` : `No ledger yet (${file})`,
        "info",
      );
      return Promise.resolve();
    },
  });

  // Pi's automatic compaction becomes a rethread: at the threshold, and after a reply that
  // silently went past the window (reason "overflow", nothing to retry). Left alone: manual
  // /compact, and recovery of a request the provider rejected as too long (willRetry), which
  // must compact to retry the failed turn.
  pi.on("session_before_compact", (event) => {
    if (event.reason === "manual" || event.willRetry) return;
    if (phase !== "idle") return { cancel: true }; // we are leaving this session anyway
    if (threshold() <= 0 || auto === "off" || auto === "fired") return;
    auto = "pending";
    return { cancel: true };
  });

  pi.on("before_agent_start", (event) => {
    if (event.messageType === "user" && isUnpack(event.prompt))
      unpackRun = true;
  });

  pi.on("agent_settled", (_event, ctx) => {
    // Advance a rethread in progress. Prompts sent here are deferred by Pi until settling ends.
    if (phase === "wait") {
      startPack(ctx);
      return;
    }
    if (phase === "pack") {
      ctx.ui.notify("rethread: move", "info");
      pi.sendUserMessage("/rethread --move", { expandPromptTemplates: true });
      return;
    }
    if (phase !== "idle") return;

    const limit = threshold();
    const pct = ctx.getContextUsage()?.percent;
    if (unpackRun) {
      unpackRun = false;
      // Loop guard: a new session already over the limit would rethread forever.
      if (auto === "pending" || (limit > 0 && pct != null && pct >= limit)) {
        auto = "off";
        ctx.ui.notify(
          `rethread: context is already ${pct != null ? `${Math.round(pct)}%` : "at Pi's compaction point"} right after the handoff; automatic rethread is off for this session. Raise --rethread-auto-percent or shorten the ledger.`,
          "warning",
        );
      }
      return;
    }
    if (limit <= 0 || auto === "fired" || auto === "off") return;
    if (auto !== "pending" && (pct == null || pct < limit)) return;
    const wasPending = auto === "pending";
    auto = "fired";
    ctx.ui.notify(
      wasPending
        ? "rethread: Pi would compact now; rethreading instead"
        : `rethread: context at ${Math.round(pct!)}%; rethreading`,
      "info",
    );
    pi.sendUserMessage("/rethread", { expandPromptTemplates: true });
  });
}
