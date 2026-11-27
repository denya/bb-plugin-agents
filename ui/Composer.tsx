// The composer (spec v3 section 5): one card as wide as the message column,
// BB's voice textarea and BB's model picker inside it. It wears BB's own
// composer tokens and keys: Enter sends on a desktop, makes a new line on a
// phone; the text grows to 40 % of the window, then scrolls.

import {
  experimental_ProviderModelPicker as ProviderModelPicker,
  useRpc,
  useSdk,
  experimental_VoiceInputTextarea as VoiceInputTextarea,
} from "@get-bb/plugin-sdk/app";
import {
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { Icon } from "@/components/ui/icon";
import type { rpcContract } from "../contract.ts";
import {
  COMPOSER_MAX_HEIGHT,
  composerHeight,
  enterKeyHint,
  enterSends,
  pasteTakesFiles,
  TOUCH_QUERY,
} from "../lib/composerInput.ts";
import { errorText, randomKey, useAgents } from "./shared.ts";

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

export interface ModelValue {
  providerId: string;
  model: string;
  reasoningLevel: string;
}

export interface ReplyTarget {
  ref: string;
  title: string;
}

interface Draft {
  text: string;
  reply: ReplyTarget | null;
}

// Drafts survive switching agents while BB runs (spec 5.3).
const drafts = new Map<string, Draft>();
const draftKey = (slug: string) => `agents:draft:${slug}`;
function loadDraft(slug: string): Draft {
  const mem = drafts.get(slug);
  if (mem) return mem;
  try {
    const raw = localStorage.getItem(draftKey(slug));
    if (raw) {
      const v = JSON.parse(raw) as Draft;
      if (typeof v.text === "string") return { text: v.text, reply: v.reply ?? null };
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
  reply,
  setReply,
}: {
  slug: string;
  agentName: string;
  personalProjectId: string | null;
  hostId: string | null;
  defaultModel: ModelValue;
  reply: ReplyTarget | null;
  setReply: (r: ReplyTarget | null) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const sdk = useSdk();
  const [text, setText] = useState(() => loadDraft(slug).text);
  const [voice, setVoice] = useState(false);
  const [files, setFiles] = useState<Attachment[]>([]);
  const [uploading, setUploading] = useState(0);
  const [pick, setPick] = useState<ModelValue | null>(null);
  const [error, setError] = useState("");
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const touch = useTouch();
  const canSend = text.trim().length > 0 && !voice && uploading === 0;
  // v3 19.5: "@" opens the list of agents this one may ask.
  const { data: agentsData } = useAgents();
  const mention = /(^|\s)@([^\s@]*)$/.exec(text);
  const mentionable = mention
    ? (agentsData?.agents ?? []).filter(
        (a) =>
          a.slug !== slug &&
          !a.archived &&
          a.mayBeAsked &&
          a.slug.startsWith("sandbox") === slug.startsWith("sandbox") &&
          a.name.toLowerCase().startsWith((mention[2] ?? "").toLowerCase()),
      )
    : [];
  const insertMention = (name: string) => {
    setText((t) => t.replace(/@([^\s@]*)$/, `@${name} `));
    textRef.current?.focus();
  };

  // Restore this agent's reply chip once, then mirror text and chip.
  useEffect(() => {
    const d = loadDraft(slug);
    if (d.reply && !reply) setReply(d.reply);
  }, [slug]);
  useEffect(() => saveDraft(slug, { text, reply }), [slug, text, reply]);

  // Grow with the text up to 40 % of the window, then scroll (spec 5.2).
  // Fit again when the window changes: an on-screen keyboard over a long
  // draft shrinks the cap, and the text must scroll instead of being cut.
  const fit = useCallback(() => {
    const el = textRef.current;
    if (!el) return;
    el.style.height = "auto";
    const max = Number.parseFloat(getComputedStyle(el).maxHeight) || Number.POSITIVE_INFINITY;
    el.style.height = `${composerHeight(el.scrollHeight, max)}px`;
    el.style.overflowY = el.scrollHeight > max ? "auto" : "hidden";
  }, []);
  useEffect(() => fit(), [text, fit]);
  useEffect(() => {
    const vv = window.visualViewport;
    window.addEventListener("resize", fit);
    vv?.addEventListener("resize", fit);
    return () => {
      window.removeEventListener("resize", fit);
      vv?.removeEventListener("resize", fit);
    };
  }, [fit]);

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

  const send = async () => {
    if (!canSend) return;
    const body = text;
    const attachments = files;
    const target = reply;
    const chosen = pick;
    setText("");
    setFiles([]);
    setReply(null);
    setPick(null);
    setError("");
    try {
      await rpc.call("chat.send", {
        slug,
        clientKey: randomKey(),
        text: body,
        attachments,
        replyTo: target?.ref ?? null,
        pick: chosen,
      });
    } catch (err) {
      setText(body);
      setFiles(attachments);
      setReply(target);
      setPick(chosen);
      setError(errorText(err));
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      enterSends(
        {
          key: e.key,
          shiftKey: e.shiftKey,
          metaKey: e.metaKey,
          ctrlKey: e.ctrlKey,
          isComposing: e.nativeEvent.isComposing,
          keyCode: e.nativeEvent.keyCode,
        },
        touch,
      )
    ) {
      e.preventDefault();
      void send();
    } else if (e.key === "Escape" && !text && reply) {
      e.preventDefault();
      setReply(null);
    }
  };

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = Array.from(e.clipboardData.files);
    if (pasteTakesFiles(Array.from(e.clipboardData.types), pasted.length)) {
      e.preventDefault();
      void upload(pasted);
    }
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    void upload(e.dataTransfer.files);
  };

  const value = pick ?? defaultModel;
  return (
    <div className="px-3 pb-[calc(0.75rem+var(--bb-content-bottom-inset,env(safe-area-inset-bottom)))] pt-2 md:px-6 md:pb-4">
      <div className="mx-auto w-full min-w-0 max-w-3xl">
        {/* biome-ignore lint/a11y/noStaticElementInteractions: drop target for files */}
        <div
          className={`relative w-full rounded-xl border bg-background text-foreground shadow-lift ${dragging ? "border-brand" : "border-border"}`}
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
        >
          {reply || files.length || uploading ? (
            <div className="flex flex-wrap gap-1.5 px-3 pt-2.5">
              {reply ? (
                <span className="flex max-w-full items-center gap-1 rounded-md bg-secondary px-2 py-0.5 text-xs text-secondary-foreground">
                  <Icon name="CornerDownRight" className="size-3" />
                  <span className="truncate">{reply.title}</span>
                  <button
                    type="button"
                    aria-label="Cancel reply"
                    onClick={() => setReply(null)}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <Icon name="X" className="size-3" />
                  </button>
                </span>
              ) : null}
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
            <div className="min-w-0 flex-1">
              <VoiceInputTextarea
                ref={textRef}
                value={text}
                onValueChange={setText}
                onVoiceInputActiveChange={setVoice}
                onKeyDown={onKeyDown}
                onPaste={onPaste}
                rows={1}
                enterKeyHint={enterKeyHint(touch)}
                placeholder={`Message ${agentName}…`}
                aria-label="Message"
                // Inline, so BB's room for the microphone below the text does not double the height.
                style={{ maxHeight: COMPOSER_MAX_HEIGHT, paddingBottom: "0.5rem" }}
                className="block w-full resize-none border-0 bg-transparent pl-4 pr-12 pt-3 text-sm leading-relaxed text-foreground outline-none placeholder:text-subtle-foreground pointer-coarse:text-base"
              />
            </div>
          </div>
          <div className="flex min-w-0 items-center gap-1 px-2 pb-2 pt-1">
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
            <div
              className={`min-w-0 overflow-hidden rounded-md ${pick ? "ring-1 ring-brand" : ""}`}
              title={
                pick
                  ? "For this message: the work runs on this model."
                  : "Agent default. Work is assigned by your routing table."
              }
            >
              {hostId ? (
                <ProviderModelPicker
                  value={value}
                  onChange={(v) =>
                    setPick({
                      providerId: v.providerId,
                      model: v.model,
                      reasoningLevel: v.reasoningLevel,
                    })
                  }
                  routing={{ kind: "host", hostId }}
                  align="start"
                />
              ) : null}
            </div>
            {pick ? (
              <button
                type="button"
                aria-label="Back to automatic"
                title="Back to automatic"
                onClick={() => setPick(null)}
                className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground"
              >
                <Icon name="X" className="size-3.5" />
              </button>
            ) : null}
            <button
              type="button"
              aria-label="Send"
              onClick={() => void send()}
              disabled={!canSend}
              className="ml-auto flex size-8 shrink-0 items-center justify-center rounded-md bg-foreground text-background transition-colors hover:bg-foreground/90 disabled:opacity-50 pointer-coarse:size-10"
            >
              <Icon name="ArrowUp" className="size-4" />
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
