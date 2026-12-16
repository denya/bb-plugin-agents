// The composer: one card as wide as the message column,
// BB's voice textarea and BB's model picker inside it. It wears BB's own
// composer tokens and keys: Enter sends on a desktop, makes a new line on a
// phone; the text grows to 40 % of the window, then scrolls.

import {
  experimental_useAppPanel as useAppPanel,
  useRpc,
  useSdk,
  experimental_VoiceInputTextarea as VoiceInputTextarea,
} from "@get-bb/plugin-sdk/app";
import {
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type PointerEvent,
  type MouseEvent as ReactMouseEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Icon } from "@/components/ui/icon";
import type { rpcContract } from "../contract.ts";
import {
  BB_VOICE_STOP_LABEL,
  BB_VOICE_TRANSCRIBING_LABEL,
  COLLAPSE_EASE,
  COLLAPSE_MS,
  COMPOSER_MAX_HEIGHT,
  composerHeight,
  composerMaxHeight,
  enterAction,
  enterKeyHint,
  isApplePlatform,
  isIPadSafari,
  isScrollGuardTarget,
  isTap,
  isVoiceStartLabel,
  pasteTakesFiles,
  resetAccidentalScroll,
  restoreDraft,
  sendAction,
  sendEnabled,
  sendLabel,
  stopPlan,
  TAP_SLOP_PX,
  TOUCH_QUERY,
  textareaPaddingBottom,
  voiceSendReady,
  voiceStatusLabel,
} from "../lib/composerInput.ts";
import { modelName, ProviderModelPicker } from "./ProviderModelPicker.tsx";
import { setPanelPart } from "./panelState.ts";
import { AGENT_TAB, errorText, randomKey, useAgents } from "./shared.ts";

interface Attachment {
  type: "localFile" | "localImage";
  path: string;
  name: string;
  mimeType: string | null;
}

/** True on a phone or tablet without a mouse; follows the device. */
function useTouch(): boolean {
  const [touch, setTouch] = useState(
    () => typeof window !== "undefined" && !!window.matchMedia?.(TOUCH_QUERY).matches,
  );
  useEffect(() => {
    const query = window.matchMedia?.(TOUCH_QUERY);
    if (!query) return;
    const on = () => setTouch(query.matches);
    on();
    query.addEventListener("change", on);
    return () => query.removeEventListener("change", on);
  }, []);
  return touch;
}

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

/** Scoped green styling for BB's built-in Stop/Transcribing button inside VoiceInputTextarea. */
const VOICE_ACTIVE_STYLE =
  `[data-voice-active="true"] button[aria-label="${BB_VOICE_STOP_LABEL}"]{background-color:var(--success);color:oklch(18% 0 0);box-shadow:0 0 0 2px color-mix(in oklab,var(--success) 32%,transparent)}` +
  `[data-voice-active="true"] button[aria-label="${BB_VOICE_STOP_LABEL}"] svg,[data-voice-active="true"] button[aria-label="${BB_VOICE_STOP_LABEL}"] path{fill:currentColor}` +
  `[data-voice-active="true"] button[aria-label="${BB_VOICE_STOP_LABEL}"]:hover{filter:brightness(0.95)}` +
  `[data-voice-active="true"] button[aria-label="${BB_VOICE_TRANSCRIBING_LABEL}"]{background-color:color-mix(in oklab,var(--success) 20%,transparent);color:var(--success-foreground)}`;

function findVoiceStartButton(target: EventTarget | null): HTMLButtonElement | null {
  const el =
    target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  const btn = el?.closest("button");
  if (!(btn instanceof HTMLButtonElement)) return null;
  return isVoiceStartLabel(btn.getAttribute("aria-label")) ? btn : null;
}

/** Which key is Mod, and whether a physical Enter on an iPad counts as on a desktop. */
const platform =
  typeof navigator === "undefined"
    ? { mac: true, ipad: false }
    : { mac: isApplePlatform(navigator.platform), ipad: isIPadSafari(navigator) };

/** A line break at the cursor, kept in the undo history like typed text. */
function insertLineBreak(el: HTMLTextAreaElement) {
  if (el.ownerDocument.execCommand?.("insertText", false, "\n")) return;
  el.setRangeText("\n", el.selectionStart, el.selectionEnd, "end");
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

/**
 * After a touch send on lift, swallow the click iOS synthesises from the same
 * tap so the message is not sent twice (as BB's own Send button does).
 */
function swallowNextClick(doc: Document) {
  const done = () => {
    window.clearTimeout(timer);
    doc.removeEventListener("click", onClick, true);
    doc.removeEventListener("pointerdown", done, true);
    doc.removeEventListener("keydown", done, true);
  };
  const onClick = (e: MouseEvent) => {
    if (e.detail === 0) return; // keyboard activation, not the tap
    done();
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  const timer = window.setTimeout(done, 1000);
  doc.addEventListener("click", onClick, true);
  doc.addEventListener("pointerdown", done, true);
  doc.addEventListener("keydown", done, true);
}

export interface ModelValue {
  providerId: string;
  model: string;
  reasoningLevel: string;
}

export interface ReplyTarget {
  /** The chat entry replied to; null only in a draft saved before replies to any message. */
  entryId: string | null;
  /** The task of a task card, for such old drafts. */
  ref: string | null;
  /** Who wrote it, as shown: "You", the agent's name, a task title. */
  by: string;
  /** One line of its text. */
  text: string;
}

/** A saved draft's chip; drafts from before entry replies held `{ref, title}`. */
function readReply(v: unknown): ReplyTarget | null {
  if (!v || typeof v !== "object") return null;
  const r = v as Record<string, unknown>;
  const str = (x: unknown) => (typeof x === "string" ? x : null);
  const entryId = str(r.entryId);
  const ref = str(r.ref);
  if (!entryId && !ref) return null;
  return {
    entryId,
    ref,
    by: str(r.by) ?? str(r.title) ?? "",
    text: str(r.text) ?? "",
  };
}

interface Draft {
  text: string;
  reply: ReplyTarget | null;
}

// Drafts survive switching agents while BB runs.
const drafts = new Map<string, Draft>();
const draftKey = (slug: string) => `agents:draft:${slug}`;
function loadDraft(slug: string): Draft {
  const mem = drafts.get(slug);
  if (mem) return mem;
  try {
    const raw = localStorage.getItem(draftKey(slug));
    if (raw) {
      const v = JSON.parse(raw) as Draft;
      if (typeof v.text === "string") return { text: v.text, reply: readReply(v.reply) };
    }
  } catch {
    // storage unavailable
  }
  return { text: "", reply: null };
}
function saveDraft(slug: string, d: Draft) {
  drafts.set(slug, d);
  try {
    if (!d.text && !d.reply) localStorage.removeItem(draftKey(slug));
    else localStorage.setItem(draftKey(slug), JSON.stringify(d));
  } catch {
    // storage unavailable
  }
}

export function Composer({
  slug,
  agentName,
  personalProjectId,
  hostId,
  defaultModel,
  workerModel,
  reply,
  setReply,
  onSend,
  onSendFailed,
  questionJump,
  onHeightChange,
}: {
  slug: string;
  agentName: string;
  personalProjectId: string | null;
  hostId: string | null;
  defaultModel: ModelValue;
  workerModel: ModelValue;
  reply: ReplyTarget | null;
  setReply: (r: ReplyTarget | null) => void;
  /** Called at send time so the chat knows whether the reader is at the end. */
  onSend?: () => void;
  /** Called when that message did not go out. */
  onSendFailed?: () => void;
  /** Called when the composer height changes (paste, voice bar) so the chat keeps its bottom anchor. */
  questionJump?: React.ReactNode;
  onHeightChange?: () => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const sdk = useSdk();
  const workerProvider = workerModel.providerId;
  const workerId = workerModel.model;
  const [workerCatalogLabel, setWorkerCatalogLabel] = useState<{
    hostId: string;
    provider: string;
    model: string;
    label: string;
  } | null>(null);
  useEffect(() => {
    if (!hostId || !workerProvider || !workerId) return;
    let active = true;
    sdk.providers
      .models({ hostId, providerId: workerProvider, preferCached: true })
      .then(({ models }) => {
        if (!active) return;
        const found = models.find((m) => m.model === workerId || m.id === workerId);
        setWorkerCatalogLabel(
          found
            ? {
                hostId,
                provider: workerProvider,
                model: workerId,
                label: found.displayName || found.model,
              }
            : null,
        );
      })
      .catch(() => {
        if (active) setWorkerCatalogLabel(null);
      });
    return () => {
      active = false;
    };
  }, [sdk, hostId, workerProvider, workerId]);
  const workerLabel =
    workerCatalogLabel?.hostId === hostId &&
    workerCatalogLabel.provider === workerProvider &&
    workerCatalogLabel.model === workerId
      ? workerCatalogLabel.label
      : modelName(workerId) || "BB picks";
  const [text, setText] = useState(() => loadDraft(slug).text);
  const [voice, setVoice] = useState(false);
  const [files, setFiles] = useState<Attachment[]>([]);
  const [uploading, setUploading] = useState(0);
  // AGT-437: the picker sets the agent's worker model (Settings → Models → Workers).
  const [workers, setWorkersState] = useState<ModelValue>(workerModel);
  const pickerUsed = useRef(false);
  const panel = useAppPanel();
  // The server's copy wins when it changes (settings, another tab, a reload).
  const workerKey = `${workerModel.providerId}|${workerModel.model}|${workerModel.reasoningLevel}`;
  useEffect(() => {
    setWorkersState(workerModel);
  }, [workerKey]);
  const setWorkers = (next: ModelValue) => {
    setWorkersState(next);
    rpc
      .call("agents.update", {
        slug,
        workerModel: {
          provider: next.providerId,
          model: next.model,
          reasoning: next.reasoningLevel,
        },
      })
      .catch((err) => {
        // A newer choice or a server update may already have replaced this one.
        setWorkersState((current) => (current === next ? workerModel : current));
        setError(errorText(err));
      });
  };
  const deskLabel = `${modelName(defaultModel.model) || "BB picks"}${defaultModel.reasoningLevel ? ` · ${defaultModel.reasoningLevel}` : ""}`;
  const [error, setError] = useState("");
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const voiceWrapRef = useRef<HTMLDivElement>(null);
  const sending = useRef(false);
  const collapseNext = useRef(false);
  const tapStart = useRef<{ id: number; x: number; y: number } | null>(null);
  const micTapStart = useRef<{
    id: number;
    x: number;
    y: number;
    button: HTMLButtonElement;
  } | null>(null);
  const touchHandled = useRef(false);
  const mounted = useRef(true);
  const onHeightChangeRef = useRef(onHeightChange);
  onHeightChangeRef.current = onHeightChange;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const touch = useTouch();
  // When the last IME composition ended (event time), for BB's iPad Enter guard.
  const compositionEndAt = useRef(Number.NEGATIVE_INFINITY);
  const canSend = !voice && sendEnabled({ text, voice, uploading });
  const sendState = { text, voice, uploading };
  // Send pressed while recording: the text when it was pressed, until the transcript lands.
  const voiceSend = useRef<{ textAtStop: string } | null>(null);
  const [sendingVoice, setSendingVoice] = useState(false);
  const [voiceTranscribing, setVoiceTranscribing] = useState(false);
  // "@" opens the list of agents this one may ask.
  const { data: agentsData } = useAgents();
  const mention = /(^|\s)@([^\s@]*)$/.exec(text);
  const me = agentsData?.agents.find((x) => x.slug === slug);
  // AGT-36 (L14): an agent with asking switched off is offered no one to ask.
  const mentionable =
    mention && me?.mayAsk !== false
      ? (agentsData?.agents ?? []).filter(
          (a) =>
            a.slug !== slug &&
            !a.archived &&
            a.mayBeAsked &&
            a.testAgent === !!me?.testAgent &&
            a.name.toLowerCase().startsWith((mention[2] ?? "").toLowerCase()),
        )
      : [];
  const insertMention = (name: string) => {
    // Only a transcript may trigger a waiting voice send.
    voiceSend.current = null;
    setSendingVoice(false);
    setText((t) => t.replace(/@([^\s@]*)$/, `@${name} `));
    textRef.current?.focus();
  };

  // As BB's composer: the cursor is in the box when a chat opens, except on a
  // phone, where focus would pop up the keyboard.
  useEffect(() => {
    if (!touch) textRef.current?.focus({ preventScroll: true });
  }, [slug]);

  // Restore this agent's reply chip once, then mirror text and chip.
  useEffect(() => {
    const d = loadDraft(slug);
    if (d.reply && !reply) setReply(d.reply);
  }, [slug]);
  useEffect(() => saveDraft(slug, { text, reply }), [slug, text, reply]);
  // Choosing a message to reply to puts the cursor in the box (not on a phone,
  // where focus opens the keyboard, and not while voice input records).
  const replyKey = reply ? (reply.entryId ?? reply.ref) : null;
  useEffect(() => {
    if (replyKey && !touch && !voice) textRef.current?.focus();
  }, [replyKey]);

  const scrollResetTimers = useRef<{ raf: number | null; timer: number | null }>({
    raf: null,
    timer: null,
  });
  const scheduleScrollReset = useCallback(() => {
    if (scrollResetTimers.current.raf !== null) {
      window.cancelAnimationFrame(scrollResetTimers.current.raf);
      scrollResetTimers.current.raf = null;
    }
    if (scrollResetTimers.current.timer !== null) {
      window.clearTimeout(scrollResetTimers.current.timer);
      scrollResetTimers.current.timer = null;
    }
    const run = () => resetAccidentalScroll(textRef.current, window);
    run();
    scrollResetTimers.current.raf = window.requestAnimationFrame(() => {
      scrollResetTimers.current.raf = null;
      run();
    });
    scrollResetTimers.current.timer = window.setTimeout(() => {
      scrollResetTimers.current.timer = null;
      run();
    }, 120);
  }, []);
  useEffect(
    () => () => {
      if (scrollResetTimers.current.raf !== null) {
        window.cancelAnimationFrame(scrollResetTimers.current.raf);
      }
      if (scrollResetTimers.current.timer !== null) {
        window.clearTimeout(scrollResetTimers.current.timer);
      }
    },
    [],
  );

  // Grow with the text up to 40 % of the window, then scroll.
  // Fit again when the window changes: an on-screen keyboard over a long
  // draft shrinks the cap, and the text must scroll instead of being cut.
  //
  // Measuring needs height:auto for a moment. The wrapper keeps its height
  // meanwhile, so the message list above never sees a one-line composer:
  // otherwise the browser clamps the list's scroll position on every key and
  // what the user is reading slides away.
  const fit = useCallback(() => {
    const el = textRef.current;
    if (!el) return;
    const wrap = el.parentElement;
    const before = el.offsetHeight;
    const wrapBefore = wrap?.offsetHeight ?? 0;
    if (wrap) wrap.style.minHeight = `${wrapBefore}px`;
    el.style.transition = "";
    el.style.maxHeight = COMPOSER_MAX_HEIGHT;
    const cssMax = Number.parseFloat(getComputedStyle(el).maxHeight) || Number.POSITIVE_INFINITY;
    const panelHeight = el.closest<HTMLElement>("[data-agents-panel]")?.clientHeight ?? 0;
    const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
    const max = composerMaxHeight({ cssMax, viewportHeight, panelHeight });
    if (Number.isFinite(max)) el.style.maxHeight = `${max}px`;
    el.style.height = "auto";
    const scrollHeight = el.scrollHeight;
    const next = composerHeight(scrollHeight, max);
    el.style.overflowY = scrollHeight > max ? "auto" : "hidden";
    const animate =
      collapseNext.current && next < before && !window.matchMedia?.(REDUCED_MOTION).matches;
    collapseNext.current = false;
    if (animate) {
      // After a send: from the old height down to one line, height only.
      el.style.height = `${before}px`;
      void el.offsetHeight;
      el.style.transition = `height ${COLLAPSE_MS}ms ${COLLAPSE_EASE}`;
      const clear = () => {
        el.style.transition = "";
        el.removeEventListener("transitionend", clear);
      };
      el.addEventListener("transitionend", clear);
      window.setTimeout(clear, COLLAPSE_MS + 100);
    }
    el.style.height = `${next}px`;
    if (wrap) wrap.style.minHeight = "";
    const wrapAfter = wrap?.offsetHeight ?? 0;
    if ((before > 0 && next !== before) || (wrapBefore > 0 && wrapAfter !== wrapBefore)) {
      onHeightChangeRef.current?.();
    }
    resetAccidentalScroll(el, window);
  }, []);
  // Fit synchronously before paint so pasted text never renders a 1-line frame that scrolls WebKit ancestors.
  useLayoutEffect(() => fit(), [text, voice, fit]);
  useEffect(() => {
    const vv = window.visualViewport;
    const onResize = () => {
      fit();
      scheduleScrollReset();
    };
    const onViewportScroll = () => scheduleScrollReset();
    window.addEventListener("resize", onResize);
    vv?.addEventListener("resize", onResize);
    vv?.addEventListener("scroll", onViewportScroll);
    return () => {
      window.removeEventListener("resize", onResize);
      vv?.removeEventListener("resize", onResize);
      vv?.removeEventListener("scroll", onViewportScroll);
    };
  }, [fit, scheduleScrollReset]);

  useEffect(() => {
    const el = textRef.current;
    if (!el) return;
    const targets: HTMLElement[] = [];
    let cur = el.parentElement;
    while (cur) {
      if (isScrollGuardTarget(cur, getComputedStyle(cur).overflowY)) {
        targets.push(cur);
      }
      cur = cur.parentElement;
    }
    const onAncestorScroll = (e: Event) => {
      const target = e.currentTarget as HTMLElement;
      if (target.scrollTop !== 0) target.scrollTop = 0;
      if (target.scrollLeft !== 0) target.scrollLeft = 0;
    };
    for (const t of targets) {
      t.addEventListener("scroll", onAncestorScroll, { passive: true });
    }
    return () => {
      for (const t of targets) {
        t.removeEventListener("scroll", onAncestorScroll);
      }
    };
  }, []);

  useEffect(() => {
    if (!voice) {
      setVoiceTranscribing(false);
      return;
    }
    const wrap = voiceWrapRef.current;
    if (!wrap) return;
    const sync = () => {
      setVoiceTranscribing(
        !!wrap.querySelector(`button[aria-label="${BB_VOICE_TRANSCRIBING_LABEL}"]`),
      );
    };
    sync();
    const mo = new MutationObserver(sync);
    mo.observe(wrap, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["aria-label"],
    });
    return () => mo.disconnect();
  }, [voice]);

  const upload = async (list: FileList | File[] | null) => {
    if (!list || !personalProjectId) return;
    for (const file of Array.from(list)) {
      setUploading((n) => n + 1);
      try {
        const res = await sdk.projects.attachments.upload({
          projectId: personalProjectId,
          clientFile: file,
          filename: file.name || "pasted.png",
        });
        setFiles((prev) => [
          ...prev,
          { type: res.type, path: res.path, name: res.name, mimeType: res.mimeType ?? null },
        ]);
      } catch (err) {
        setError(`Upload failed: ${errorText(err)}`);
      } finally {
        setUploading((n) => n - 1);
      }
    }
  };

  // The key of a send that failed, with its text: sending the same text again
  // reuses it, so a send the server took before its answer was lost is not doubled.
  // AGT-36: the same text with other files or another reply is a new message
  // (the server returns the first one for a key it has seen).
  const failedSend = useRef<{ body: string; key: string } | null>(null);
  const send = async () => {
    // One message per tap: a touch send on lift and a late click, or Enter
    // pressed twice in one frame, cannot send it again. The lock lasts only
    // until React has cleared the text; a follow-up can be sent while the
    // first message is still going out.
    if (!canSend || sending.current) return;
    sending.current = true;
    queueMicrotask(() => {
      sending.current = false;
    });
    const body = text;
    const attachments = files;
    const target = reply;
    const sameAs = JSON.stringify([
      body,
      attachments,
      target?.ref ?? null,
      target?.entryId ?? null,
    ]);
    const clientKey = failedSend.current?.body === sameAs ? failedSend.current.key : randomKey();
    failedSend.current = null;
    collapseNext.current = true;
    onSend?.();
    setText("");
    setFiles([]);
    setReply(null);
    setError("");
    try {
      await rpc.call("chat.send", {
        slug,
        clientKey,
        text: body,
        attachments,
        replyTo: target?.ref ?? null,
        replyEntry: target?.entryId ?? null,
      });
    } catch (err) {
      failedSend.current = { body: sameAs, key: clientKey };
      onSendFailed?.();
      // Nothing is lost: the text comes back, ahead of anything typed since.
      if (!mounted.current) {
        // They switched to another agent meanwhile: put it back in that draft.
        const d = loadDraft(slug);
        saveDraft(slug, { text: restoreDraft(body, d.text), reply: d.reply ?? target });
        return;
      }
      setText((now) => restoreDraft(body, now));
      setFiles((now) => [...attachments, ...now.filter((f) => !attachments.includes(f))]);
      if (target) setReply(target);
      setError(errorText(err));
    }
  };

  // Send while recording (as BB's own composer): stop the recording with BB's
  // Stop button, then send once the transcript is in the text.
  const dropVoiceSend = useCallback(() => {
    voiceSend.current = null;
    setSendingVoice(false);
  }, []);
  const stopAndSend = () => {
    if (voiceSend.current) return;
    const wrap = textRef.current?.parentElement;
    const button = wrap?.querySelector<HTMLButtonElement>(
      `button[aria-label="${BB_VOICE_STOP_LABEL}"], button[aria-label="${BB_VOICE_TRANSCRIBING_LABEL}"]`,
    );
    const plan = stopPlan(
      button ? { label: button.getAttribute("aria-label") ?? "", disabled: button.disabled } : null,
    );
    if (plan === "missing") {
      setError("Could not stop voice input. Press Stop, then Send.");
      return;
    }
    voiceSend.current = { textAtStop: text };
    setSendingVoice(true);
    if (plan === "click") button?.click();
  };
  const press = () => {
    if (voiceSend.current) return; // the voice send already on its way decides
    const action = sendAction(sendState);
    if (action === "send") void send();
    else if (action === "stop-and-send") stopAndSend();
  };
  // BB puts the transcript into the text before it reports voice input over,
  // so the moment it is over decides: transcript in, send; failed or
  // cancelled, nothing armed stays behind for a later recording or Retry.
  useEffect(() => {
    const pending = voiceSend.current;
    if (!pending || voice) return;
    dropVoiceSend();
    if (voiceSendReady(pending.textAtStop, text)) void send();
  }, [voice, text]);
  useEffect(() => dropVoiceSend, [dropVoiceSend]);

  // Send button on a phone (as BB's own composer): the press never takes
  // focus from the text, so the keyboard stays and nothing moves under the
  // finger; the message goes on lift, and the click iOS sends later is eaten.
  const onSendPointerDown = (e: PointerEvent<HTMLButtonElement>) => {
    touchHandled.current = false;
    tapStart.current =
      e.pointerType === "touch" && e.isPrimary && e.button === 0
        ? { id: e.pointerId, x: e.clientX, y: e.clientY }
        : null;
  };
  const onSendPointerMove = (e: PointerEvent<HTMLButtonElement>) => {
    const start = tapStart.current;
    if (!start || start.id !== e.pointerId) return;
    // Only the slide counts while the finger is down; where it lifts is checked on lift.
    if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > TAP_SLOP_PX) {
      tapStart.current = null;
      touchHandled.current = true;
    }
  };
  const onSendPointerUp = (e: PointerEvent<HTMLButtonElement>) => {
    const start = tapStart.current;
    tapStart.current = null;
    if (!start || start.id !== e.pointerId) return;
    touchHandled.current = true;
    if (!isTap(start, { x: e.clientX, y: e.clientY }, e.currentTarget.getBoundingClientRect()))
      return;
    swallowNextClick(e.currentTarget.ownerDocument);
    press();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const action = enterAction(
      {
        key: e.key,
        code: e.nativeEvent.code,
        shiftKey: e.shiftKey,
        metaKey: e.metaKey,
        ctrlKey: e.ctrlKey,
        altKey: e.altKey,
        isComposing: e.nativeEvent.isComposing,
        keyCode: e.nativeEvent.keyCode,
      },
      {
        touch,
        mac: platform.mac,
        ipad: platform.ipad,
        sinceCompositionEnd: e.nativeEvent.timeStamp - compositionEndAt.current,
      },
    );
    if (action === "send") {
      e.preventDefault();
      press();
    } else if (action === "none") {
      e.preventDefault();
    } else if (action === "newline" && (e.metaKey || e.ctrlKey || e.altKey)) {
      // The browser adds no line for a modified Enter; BB's editor does.
      e.preventDefault();
      insertLineBreak(e.currentTarget);
    } else if (
      action === "default" &&
      e.key === "Enter" &&
      !e.nativeEvent.isComposing &&
      e.nativeEvent.keyCode !== 229
    ) {
      // An IME commit on an iPad: BB lets it through once, then Enter counts again.
      compositionEndAt.current = Number.NEGATIVE_INFINITY;
    } else if (e.key === "Escape" && !voice) {
      // Escape drops the reply; it never leaves the box: BB takes an Escape the
      // box lets through as «leave Agents» (AGT-122).
      e.preventDefault();
      e.stopPropagation();
      if (reply) setReply(null);
    }
  };

  const onVoiceMouseDownCapture = (e: ReactMouseEvent<HTMLDivElement>) => {
    const btn = findVoiceStartButton(e.target);
    if (btn && !btn.disabled) e.preventDefault();
  };
  const onVoicePointerDownCapture = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== "touch" || !e.isPrimary || e.button !== 0) {
      micTapStart.current = null;
      return;
    }
    const btn = findVoiceStartButton(e.target);
    micTapStart.current =
      btn && !btn.disabled ? { id: e.pointerId, x: e.clientX, y: e.clientY, button: btn } : null;
  };
  const onVoicePointerMoveCapture = (e: PointerEvent<HTMLDivElement>) => {
    const start = micTapStart.current;
    if (!start || start.id !== e.pointerId) return;
    if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > TAP_SLOP_PX) {
      micTapStart.current = null;
    }
  };
  const onVoicePointerCancelCapture = (e: PointerEvent<HTMLDivElement>) => {
    if (micTapStart.current?.id === e.pointerId) micTapStart.current = null;
  };
  const onVoicePointerUpCapture = (e: PointerEvent<HTMLDivElement>) => {
    const start = micTapStart.current;
    micTapStart.current = null;
    if (!start || start.id !== e.pointerId) return;
    const { button } = start;
    if (!button.isConnected || button.disabled) return;
    if (!isTap(start, { x: e.clientX, y: e.clientY }, button.getBoundingClientRect())) return;
    const doc = button.ownerDocument;
    button.click();
    swallowNextClick(doc);
  };

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = Array.from(e.clipboardData.files);
    if (pasteTakesFiles(Array.from(e.clipboardData.types), pasted.length)) {
      e.preventDefault();
      void upload(pasted);
    }
    scheduleScrollReset();
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    void upload(e.dataTransfer.files);
  };

  return (
    <div className="px-3 pb-[calc(0.75rem+var(--bb-content-bottom-inset,env(safe-area-inset-bottom)))] pt-2 md:px-6 md:pb-4">
      <div className="mx-auto w-full min-w-0 max-w-3xl">
        <style>{VOICE_ACTIVE_STYLE}</style>
        {/* biome-ignore lint/a11y/noStaticElementInteractions: drop target for files */}
        <div
          data-voice-active={voice ? "true" : undefined}
          className={`relative w-full rounded-xl border bg-background text-foreground shadow-lift transition-colors ${
            voice
              ? "border-success ring-1 ring-success/35"
              : dragging
                ? "border-(--timeline-accent)"
                : "border-border"
          }`}
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
        >
          {voice ? (
            <div
              data-voice-indicator=""
              className="flex items-center gap-2 px-3 pt-2.5 text-xs font-medium text-success-foreground"
            >
              <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-success text-[oklch(18%_0_0)]">
                <Icon name="Mic" className="size-3" />
              </span>
              <span
                aria-hidden="true"
                className="size-2 shrink-0 rounded-full bg-success animate-pulse motion-reduce:animate-none"
              />
              <span>{voiceStatusLabel(voice, sendingVoice, voiceTranscribing)}</span>
            </div>
          ) : null}
          {reply ? (
            <div className="flex min-w-0 items-center gap-2 px-3 pt-2.5" data-reply-preview="">
              <Icon name="CornerDownLeft" className="size-4 shrink-0 text-brand" />
              <div className="min-w-0 flex-1 border-l-2 border-brand pl-2 text-xs leading-4">
                <div className="truncate font-medium text-brand">{reply.by}</div>
                {reply.text ? (
                  <div className="truncate text-muted-foreground">{reply.text}</div>
                ) : null}
              </div>
              <button
                type="button"
                aria-label="Cancel reply"
                title="Cancel reply"
                onClick={() => setReply(null)}
                className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground [@media(hover:none)_and_(pointer:coarse)]:size-9"
              >
                <Icon name="X" className="size-3.5" />
              </button>
            </div>
          ) : null}
          {files.length || uploading ? (
            <div className="flex flex-wrap gap-1.5 px-3 pt-2.5">
              {files.map((f) => (
                <span
                  key={f.path}
                  className="flex items-center gap-1 rounded-md bg-secondary px-2 py-0.5 text-xs text-secondary-foreground"
                >
                  <Icon name="File" className="size-3" />
                  {f.name}
                  <button
                    type="button"
                    aria-label={`Remove ${f.name}`}
                    onClick={() => setFiles((prev) => prev.filter((x) => x.path !== f.path))}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <Icon name="X" className="size-3" />
                  </button>
                </span>
              ))}
              {uploading ? (
                <span className="flex items-center gap-1 rounded-md bg-secondary px-2 py-0.5 text-xs text-muted-foreground">
                  <Icon name="Spinner" className="size-3 animate-spin" /> uploading
                </span>
              ) : null}
            </div>
          ) : null}
          {mentionable.length ? (
            <div className="flex flex-wrap gap-1 px-3 pt-2.5" role="listbox" aria-label="Agents">
              {mentionable.slice(0, 6).map((a) => (
                <button
                  key={a.slug}
                  type="button"
                  role="option"
                  aria-selected={false}
                  onClick={() => insertMention(a.name)}
                  className="rounded-md bg-secondary px-2 py-0.5 text-xs text-secondary-foreground hover:bg-state-hover"
                >
                  @{a.name}
                </button>
              ))}
            </div>
          ) : null}
          <div className="flex items-end">
            <div
              ref={voiceWrapRef}
              className="min-w-0 flex-1"
              onMouseDownCapture={onVoiceMouseDownCapture}
              onPointerDownCapture={onVoicePointerDownCapture}
              onPointerMoveCapture={onVoicePointerMoveCapture}
              onPointerUpCapture={onVoicePointerUpCapture}
              onPointerCancelCapture={onVoicePointerCancelCapture}
            >
              <VoiceInputTextarea
                ref={textRef}
                value={text}
                onValueChange={setText}
                onVoiceInputActiveChange={setVoice}
                onKeyDown={onKeyDown}
                onPaste={onPaste}
                onFocus={scheduleScrollReset}
                onBlur={scheduleScrollReset}
                onCompositionEnd={(e) => {
                  compositionEndAt.current = e.nativeEvent.timeStamp;
                }}
                // Typing cancels a waiting voice send: only the transcript may
                // trigger it, and BB delivers that without an input event.
                onInput={() => {
                  if (voiceSend.current) dropVoiceSend();
                  scheduleScrollReset();
                }}
                rows={1}
                enterKeyHint={enterKeyHint(touch)}
                placeholder={`Message ${agentName}…`}
                aria-label="Message"
                // Inline: at rest BB's room below the text would double the height; while recording BB's bar needs it.
                style={{
                  maxHeight: COMPOSER_MAX_HEIGHT,
                  paddingBottom: textareaPaddingBottom(voice),
                }}
                className="block w-full resize-none border-0 bg-transparent pl-4 pr-12 pt-3 text-sm leading-relaxed text-foreground outline-none placeholder:text-subtle-foreground pointer-coarse:text-base"
              />
            </div>
          </div>
          <div className="flex min-w-0 items-center gap-0.5 px-1.5 pb-2 pt-1 sm:gap-1 sm:px-2">
            <button
              type="button"
              aria-label="Attach files"
              onClick={() => fileInput.current?.click()}
              disabled={!personalProjectId}
              className="flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground pointer-coarse:size-10"
            >
              <Icon name="Plus" className="size-4" />
            </button>
            <input
              ref={fileInput}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => {
                void upload(e.target.files);
                e.target.value = "";
              }}
            />
            {/* AGT-437: on a phone each label sits small above its value, all in one row. */}
            <div className="flex min-w-0 shrink-0 flex-col items-start sm:flex-row sm:items-center sm:gap-1">
              <span className="shrink-0 whitespace-nowrap pl-1 text-[10px] leading-3 text-muted-foreground sm:pl-0 sm:text-xs">
                Workers
              </span>
              <fieldset
                className="min-w-0 shrink-0 rounded-md"
                onPointerDownCapture={(e) => {
                  if (e.isTrusted) pickerUsed.current = true;
                }}
                onKeyDownCapture={(e) => {
                  if (e.isTrusted && (e.key === "Enter" || e.key === " "))
                    pickerUsed.current = true;
                }}
                aria-label="Worker model"
                title="Model for the work this agent starts. Same setting as Settings → Models → Workers."
              >
                {hostId ? (
                  <ProviderModelPicker
                    value={workers}
                    onChange={(v) => {
                      // The BB picker may echo its catalog before the user opens it;
                      // without this guard opening the chat would write a setting.
                      if (!pickerUsed.current) return;
                      pickerUsed.current = false;
                      setWorkers({
                        providerId: v.providerId,
                        model: v.model,
                        reasoningLevel: v.reasoningLevel,
                      });
                    }}
                    routing={{ kind: "host", hostId }}
                    align="start"
                  />
                ) : (
                  <span className="text-xs text-muted-foreground">{workerLabel}</span>
                )}
              </fieldset>
            </div>
            <button
              type="button"
              onClick={() => {
                setPanelPart(slug, "settings");
                panel.openTab({ tab: AGENT_TAB });
              }}
              title="Front-desk model. Change it in Settings → Models."
              aria-label={`Front desk: ${deskLabel}. Open settings`}
              className="flex min-w-0 flex-1 flex-col items-start rounded-md px-0.5 text-left text-muted-foreground hover:text-foreground sm:flex-row sm:items-center sm:gap-1"
              data-desk-model=""
            >
              <span className="shrink-0 whitespace-nowrap text-[10px] leading-3 sm:text-xs">
                Front desk<span className="hidden sm:inline">:</span>
              </span>
              <span className="w-full min-w-0 truncate text-[11px] sm:w-auto sm:text-xs">
                {modelName(defaultModel.model) || "BB picks"}
                {defaultModel.reasoningLevel ? (
                  <span className="hidden sm:inline"> · {defaultModel.reasoningLevel}</span>
                ) : null}
              </span>
            </button>
            {questionJump}
            <button
              type="button"
              aria-label={sendLabel(voice, sendingVoice)}
              title={voice && !sendingVoice ? "Stop recording and send" : undefined}
              onPointerDown={onSendPointerDown}
              onPointerMove={onSendPointerMove}
              onPointerUp={onSendPointerUp}
              onPointerCancel={() => {
                if (tapStart.current) touchHandled.current = true;
                tapStart.current = null;
              }}
              onMouseDown={(e) => e.preventDefault()}
              onClick={(e) => {
                if (touchHandled.current && e.detail > 0) return;
                press();
              }}
              disabled={sendingVoice || !sendEnabled(sendState)}
              className={`ml-auto flex size-8 shrink-0 items-center justify-center rounded-md bg-foreground text-background transition-colors hover:bg-foreground/90 pointer-coarse:size-10 ${sendingVoice ? "disabled:opacity-100" : "disabled:opacity-50"}`}
            >
              {sendingVoice ? (
                <Icon name="Spinner" className="size-4 animate-spin" />
              ) : (
                <Icon name="ArrowUp" className="size-4" />
              )}
            </button>
          </div>
        </div>
        {error ? (
          <p className="mt-1 text-xs text-destructive-text" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </div>
  );
}
