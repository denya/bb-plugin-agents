// The Agent tab: one fixed tab. Top tabs Starred,
// Artifacts, Routines and Settings; Settings has General, Memory, Skills
// and Threads.

import {
  experimental_copyToClipboard as copyToClipboard,
  experimental_FileLink as FileLink,
  Markdown,
  UrlLink,
  experimental_useAppPanel as useAppPanel,
  useBbNavigate,
  useRpc,
  experimental_useRpcQuery as useRpcQuery,
} from "@get-bb/plugin-sdk/app";
import {
  type ChangeEvent,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import { Icon } from "@/components/ui/icon";
import { rpcContract } from "../contract.ts";
import { PARTS, routinesLabel, SETTINGS_TABS, TOP_TABS, topTabOf } from "../lib/agentNav.ts";
import { firstIdentityLine } from "../lib/identity.ts";
import type { AgentSummary } from "../lib/ops.ts";
import type { StarImage, StarRow } from "../lib/stars.ts";
import { WHO_LINE_MAX } from "../lib/types.ts";
import { setBindingWrite } from "../lib/uiRpcInput.ts";
import { Avatar } from "./Avatar.tsx";
import { CircleConfiguration } from "./CirclesSettings.tsx";
import { DeleteAgent } from "./DeleteAgent.tsx";
import { Menu, type MenuItem } from "./Menu.tsx";
import { modelName, ProviderModelPicker } from "./ProviderModelPicker.tsx";
import {
  isNarrow,
  jumpFromStar,
  requestScroll,
  setPanelPart,
  useLastSettingsPart,
  usePanelPart,
  useStarFocus,
} from "./panelState.ts";
import { RoutinesPart } from "./RoutinesPart.tsx";
import { errorText, PANEL_ID, useAgents, useCurrentAgent } from "./shared.ts";
import { plainText, RichText } from "./Vis.tsx";

const INSTRUCTIONS_LIMIT = 16_000;
const chars = (s: string) => [...s].length;
const fmt = (n: number) => n.toLocaleString("en-US");
const day = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short" });

const btn =
  "inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground disabled:opacity-40";
const field =
  "w-full rounded-md border border-input bg-transparent px-2.5 py-1.5 text-sm outline-none placeholder:text-muted-foreground focus:border-ring";

function Section({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <section className="space-y-2 border-b border-border py-4 first:pt-1 last:border-b-0">
      <div>
        <h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
        {hint ? <p className="mt-0.5 text-xs text-muted-foreground/80">{hint}</p> : null}
      </div>
      {children}
    </section>
  );
}

type ModelPick = { providerId: string; model: string; reasoningLevel: string };

/**
 * AGT-310: one model setting (front desk or workers). Unset shows the plugin
 * default with a muted caption; "Use the plugin default" only when set. Below
 * 400 px the label, picker and button stack.
 */
export function ModelRow({
  label,
  hint,
  own,
  value,
  hostId,
  onPick,
  onDefault,
}: {
  label: string;
  hint: string;
  own: boolean;
  value: ModelPick;
  hostId: string | null | undefined;
  onPick: (v: ModelPick) => void;
  onDefault: () => void;
}) {
  return (
    <div className="flex flex-col gap-1.5 min-[400px]:flex-row min-[400px]:items-center min-[400px]:gap-3">
      <div className="min-w-0 min-[400px]:w-28 min-[400px]:shrink-0">
        <div className="text-sm text-foreground">{label}</div>
        <div className="text-xs text-muted-foreground/80">{hint}</div>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {hostId ? (
          <ProviderModelPicker
            value={value}
            onChange={onPick}
            routing={{ kind: "host", hostId }}
            align="start"
          />
        ) : !value.providerId || !value.model ? (
          <span className="text-xs text-muted-foreground">Waiting for the default model</span>
        ) : null}
        {own ? (
          <button type="button" className={btn} onClick={onDefault}>
            Use the plugin default
          </button>
        ) : (
          <span className="text-xs text-muted-foreground">plugin default</span>
        )}
      </div>
    </div>
  );
}

function useAct() {
  const [msg, setMsg] = useState<{ text: string; error: boolean } | null>(null);
  const act = async (work: () => Promise<unknown>, done?: string): Promise<boolean> => {
    try {
      await work();
      setMsg(done ? { text: done, error: false } : null);
      return true;
    } catch (err) {
      setMsg({ text: errorText(err), error: true });
      return false;
    }
  };
  const line = msg ? (
    <p
      className={`text-xs ${msg.error ? "text-destructive-text" : "text-muted-foreground"}`}
      role="status"
    >
      {msg.text}
    </p>
  ) : null;
  return { act, line };
}

// ----- Files -----------------------------------------------------------------

const FILE_ICONS: Record<string, string> = {
  link: "Link",
  image: "File",
  table: "ListTodo",
  document: "File",
  code: "Code",
  other: "File",
};

function FilesPart({ slug }: { slug: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const panel = useAppPanel();
  const q = useRpcQuery({ contract: rpcContract, method: "artifacts.list", input: { slug } });
  const [notes, setNotes] = useState<Record<string, string>>({});
  const items = q.data?.items ?? [];
  if (!items.length)
    return (
      <p className="py-6 text-center text-sm text-muted-foreground">
        Files and links the agent makes will be listed here.
      </p>
    );
  const pin = (id: string, pinned: boolean) =>
    void rpc
      .call("artifacts.pin", { slug, id, pinned })
      .then((r) => {
        if (r.copied === false && r.reason)
          setNotes((n) => ({ ...n, [id]: `Pinned without a copy: ${r.reason}.` }));
        return q.refetch();
      })
      .catch((err) => setNotes((n) => ({ ...n, [id]: errorText(err) })));
  const cls = "block truncate text-sm text-foreground hover:underline";
  const pinned = items.filter((a) => a.pinned);
  const recent = items.filter((a) => !a.pinned);
  const row = (a: (typeof items)[number]) => (
    <li key={a.id} className="group/file py-2">
      <div className="flex items-center gap-2.5">
        <Icon
          name={FILE_ICONS[a.icon] ?? "File"}
          className={`size-4 shrink-0 ${a.missing ? "text-muted-foreground/50" : "text-muted-foreground"}`}
        />
        <div className="min-w-0 flex-1">
          {a.missing ? (
            <span className="block truncate text-sm text-muted-foreground">{a.label}</span>
          ) : a.url ? (
            <UrlLink href={a.url} className={cls}>
              {a.label}
            </UrlLink>
          ) : a.open ? (
            <FileLink target={a.open} className={cls}>
              {a.label}
            </FileLink>
          ) : (
            <span className="block truncate text-sm">{a.label}</span>
          )}
          <p className="truncate text-xs text-muted-foreground">
            {a.missing ? "The workspace of this file was closed." : `${a.taskTitle} · ${day(a.ts)}`}
          </p>
        </div>
        {a.pinned ? (
          <Icon
            name="Pin"
            className="size-3.5 text-muted-foreground group-hover/file:hidden [@media(hover:none)_and_(pointer:coarse)]:hidden"
          />
        ) : null}
        {/* Hover-only on desktop; always there on touch, which has no hover (D3). */}
        <span className="hidden gap-0.5 group-focus-within/file:flex group-hover/file:flex [@media(hover:none)_and_(pointer:coarse)]:flex">
          <button type="button" className={btn} onClick={() => pin(a.id, !a.pinned)}>
            {a.pinned ? "Unpin" : "Pin"}
          </button>
          <button
            type="button"
            className={btn}
            onClick={() => {
              requestScroll(slug, a.anchor);
              // On a phone the panel covers the chat: step aside, as a star's jump does.
              if (isNarrow()) panel.close();
            }}
          >
            Show in chat
          </button>
        </span>
      </div>
      {notes[a.id] ? (
        <p className="mt-1 pl-6 text-xs text-muted-foreground">{notes[a.id]}</p>
      ) : null}
    </li>
  );
  return (
    <div className="space-y-3">
      {pinned.length ? (
        <div>
          <h3 className="text-xs font-medium text-muted-foreground">Pinned</h3>
          <ul className="divide-y divide-border">{pinned.map(row)}</ul>
        </div>
      ) : null}
      {recent.length ? (
        <div>
          {pinned.length ? (
            <h3 className="text-xs font-medium text-muted-foreground">Recent</h3>
          ) : null}
          <ul className="divide-y divide-border">{recent.map(row)}</ul>
        </div>
      ) : null}
    </div>
  );
}

// ----- Starred -----------------------------------------------------------------

type StarItem = StarRow;

function starImageSrc(slug: string, s: StarItem, img: StarImage): string {
  if (img.kind === "url") return img.url;
  const base = `/api/v1/plugins/agents/http/star-image?slug=${encodeURIComponent(slug)}&entry=${encodeURIComponent(s.anchor)}`;
  return img.kind === "attachment"
    ? `${base}&handle=${encodeURIComponent(img.handle)}`
    : `${base}&file=${img.index}`;
}

function StarThumbs({
  slug,
  star,
  large,
  onOpen,
}: {
  slug: string;
  star: StarItem;
  large: boolean;
  onOpen: (src: string) => void;
}) {
  if (!star.images.length) return null;
  return (
    <div className={large ? "mt-2 grid grid-cols-2 gap-1.5" : "mt-1.5 flex gap-1.5"}>
      {star.images.map((img, i) => {
        const src = starImageSrc(slug, star, img);
        return (
          <button
            key={i}
            type="button"
            aria-label={img.name || "Image"}
            onClick={(e) => {
              e.stopPropagation();
              onOpen(src);
            }}
            className={`overflow-hidden rounded-md border border-border bg-secondary ${large ? "aspect-[4/3] w-full" : "size-14 shrink-0"}`}
          >
            <img
              src={src}
              alt={img.name}
              loading="lazy"
              className="size-full object-cover"
              draggable={false}
            />
          </button>
        );
      })}
    </div>
  );
}

export function StarCard({
  slug,
  star,
  open,
  onToggle,
  onImage,
  agent,
  onJump,
}: {
  slug: string;
  star: StarItem;
  open: boolean;
  onToggle: () => void;
  onImage: (src: string) => void;
  /** AGT-627: whose star it is, in the list of all agents. */
  agent?: string;
  /** AGT-627: that list is outside the agent's chat: go there after «Open in chat». */
  onJump?: () => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const panel = useAppPanel();
  const [copied, setCopied] = useState(false);
  const jump = () => {
    jumpFromStar(slug, star.key, star.anchor);
    if (isNarrow()) panel.close();
    onJump?.();
  };
  const icon =
    star.kind === "user" ? "MessageSquare" : star.kind === "result" ? "CircleCheck" : "Sparkles";
  const chips = star.attachments.length + star.files.length;
  const action =
    "inline-flex h-8 items-center gap-1.5 rounded-md px-2.5 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground";
  return (
    <li
      data-star={star.key}
      className={`rounded-xl border transition-colors ${open ? "border-border bg-secondary/40" : "border-transparent hover:bg-state-hover"}`}
    >
      <div className="flex items-start gap-1">
        <button
          type="button"
          aria-expanded={open}
          onClick={onToggle}
          className="min-w-0 flex-1 px-2.5 py-2 text-left"
        >
          <p className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
            <Icon name={icon} fallback="Star" className="size-3.5 shrink-0" />
            <span className="shrink-0 font-medium text-foreground/80">{star.by}</span>
            {agent && agent !== star.by ? <span className="truncate">· {agent}</span> : null}
            <span className="shrink-0">· {day(star.ts)}</span>
            {star.title ? <span className="truncate">· {star.title}</span> : null}
          </p>
          {open ? null : (
            <>
              {star.text ? (
                <p className="mt-0.5 line-clamp-3 whitespace-pre-line text-sm [overflow-wrap:anywhere]">
                  {star.text}
                </p>
              ) : null}
              <StarThumbs slug={slug} star={star} large={false} onOpen={onImage} />
              {chips ? (
                <p className="mt-1 flex items-center gap-1 text-xs text-muted-foreground">
                  <Icon name="Paperclip" className="size-3" />
                  {chips === 1 ? "1 file" : `${chips} files`}
                </p>
              ) : null}
            </>
          )}
        </button>
        <button
          type="button"
          aria-label="Open in chat"
          title="Open in chat"
          onClick={jump}
          className="mr-1 mt-1.5 flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground"
        >
          <Icon name="ArrowUpRight" className="size-4" />
        </button>
      </div>
      {open ? (
        <div className="px-2.5 pb-2">
          {star.body.trim() ? (
            <div className="min-w-0 text-sm leading-6 [overflow-wrap:anywhere] [&_img]:max-w-full [&_pre]:max-w-full [&_pre]:overflow-x-auto">
              <RichText slug={slug} text={star.body} vis={star.vis} />
            </div>
          ) : null}
          <StarThumbs slug={slug} star={star} large onOpen={onImage} />
          {star.files.length || star.attachments.length ? (
            <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-sm">
              {star.files.map((f) =>
                "url" in f ? (
                  <UrlLink
                    key={f.url}
                    href={f.url}
                    className="inline-flex items-center gap-1 underline decoration-border underline-offset-2"
                  >
                    <Icon name="Link" className="size-3.5 text-muted-foreground" />
                    {f.label}
                  </UrlLink>
                ) : (
                  <FileLink
                    key={`${f.target.kind}:${f.target.path}`}
                    target={f.target}
                    className="inline-flex items-center gap-1 underline decoration-border underline-offset-2"
                  >
                    <Icon name="File" className="size-3.5 text-muted-foreground" />
                    {f.label}
                  </FileLink>
                ),
              )}
              {star.attachments.map((name) => (
                <span key={name} className="inline-flex items-center gap-1 text-muted-foreground">
                  <Icon name="File" className="size-3.5" />
                  {name}
                </span>
              ))}
            </div>
          ) : null}
          <div className="-mx-1 mt-2 flex flex-wrap items-center gap-0.5 border-t border-border pt-1.5">
            <button type="button" className={action} onClick={jump}>
              <Icon name="ArrowUpRight" className="size-3.5" />
              Open in chat
            </button>
            <button
              type="button"
              className={action}
              onClick={() => {
                void copyToClipboard({ text: plainText(star.body) });
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              }}
            >
              <Icon name={copied ? "Check" : "Copy"} className="size-3.5" />
              {copied ? "Copied" : "Copy"}
            </button>
            <button
              type="button"
              className={`${action} ml-auto`}
              onClick={() =>
                void rpc.call("stars.set", {
                  slug,
                  key: star.key as `e:${string}`,
                  starred: false,
                })
              }
            >
              <Icon name="StarOff" className="size-3.5" />
              Unstar
            </button>
          </div>
        </div>
      ) : null}
    </li>
  );
}

export function ImageViewer({ src, onClose }: { src: string; onClose: () => void }) {
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a backdrop
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"
      onClick={onClose}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        // AGT-627: this Escape is taken: the list behind the image stays.
        e.preventDefault();
        onClose();
      }}
    >
      <img src={src} alt="" className="max-h-full max-w-full rounded-lg object-contain" />
      <button
        type="button"
        aria-label="Close"
        onClick={onClose}
        className="absolute right-3 top-[max(0.75rem,env(safe-area-inset-top))] flex size-9 items-center justify-center rounded-full bg-black/60 text-white"
      >
        <Icon name="X" className="size-5" />
      </button>
    </div>
  );
}

function StarredPart({ slug }: { slug: string }) {
  const q = useRpcQuery({ contract: rpcContract, method: "stars.list", input: { slug } });
  const items = q.data?.items ?? [];
  const [open, setOpen] = useState<string | null>(null);
  const [viewer, setViewer] = useState<string | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const focus = useStarFocus(slug);
  // Asked from the chat: expand that card and bring it into view.
  useEffect(() => {
    if (!focus) return;
    setOpen(focus.key);
    const frame = requestAnimationFrame(() =>
      listRef.current
        ?.querySelector(`[data-star="${CSS.escape(focus.key)}"]`)
        ?.scrollIntoView({ block: "nearest", behavior: "smooth" }),
    );
    return () => cancelAnimationFrame(frame);
  }, [focus]);
  if (!items.length)
    return (
      <p className="py-6 text-center text-sm text-muted-foreground">
        Star a message or a result to keep it at hand.
      </p>
    );
  return (
    <>
      <ul ref={listRef} className="space-y-1">
        {items.map((s) => (
          <StarCard
            key={s.key}
            slug={slug}
            star={s}
            open={open === s.key}
            onToggle={() => setOpen(open === s.key ? null : s.key)}
            onImage={setViewer}
          />
        ))}
      </ul>
      {viewer ? <ImageViewer src={viewer} onClose={() => setViewer(null)} /> : null}
    </>
  );
}

// ----- Memory -------------------------------------------------------------------

/** One line at the bottom of the notes. */
function SharedMemoryLine() {
  const rpc = useRpc<typeof rpcContract>();
  const q = useRpcQuery({ contract: rpcContract, method: "memory.status", input: null });
  const [busy, setBusy] = useState(false);
  const st = q.data;
  const cls =
    "mt-3 flex items-center gap-2 border-t border-border pt-3 text-xs text-muted-foreground";
  if (!st || st.state === "off") return <p className={cls}>Shared memory is off.</p>;
  if (st.state === "ok")
    return (
      <p className={cls}>
        Shared memory: connected.{" "}
        {st.pending ? `${st.pending} notes are waiting to be sent.` : "All notes are saved there."}
      </p>
    );
  const since = st.downSince
    ? new Date(st.downSince).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    : "";
  return (
    <p className={cls}>
      <span className="flex-1">
        Shared memory can't be reached{since ? ` since ${since}` : ""}.
        {st.pending ? ` ${st.pending} notes will be sent when it is back.` : ""}
      </span>
      <button
        type="button"
        className={btn}
        disabled={busy}
        onClick={() => {
          setBusy(true);
          void rpc
            .call("memory.flush", null)
            .then(() => q.refetch())
            .finally(() => setBusy(false));
        }}
      >
        Try now
      </button>
    </p>
  );
}

function NoteRow({
  slug,
  note,
}: {
  slug: string;
  note: {
    id: string;
    text: string;
    by: string;
    createdAt: string;
    sync: { state: string; error: string | null };
  };
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [edit, setEdit] = useState<string | null>(null);
  const { act, line } = useAct();
  const save = () =>
    void act(async () => {
      if (edit === null) return;
      if (edit.trim() && edit.trim() !== note.text)
        await rpc.call("notes.save", { slug, id: note.id, text: edit.trim() });
      setEdit(null);
    });
  const mark =
    note.sync.state === "pending" ? (
      <Icon name="Clock" className="size-3.5" aria-label="Waiting to be copied to shared memory" />
    ) : note.sync.state === "failed" ? (
      <span title={note.sync.error ?? "Not copied"}>
        <Icon name="AlertTriangle" className="size-3.5 text-warning-text" />
      </span>
    ) : note.sync.state === "local-only" ? (
      <span title="Kept on this machine only: it looks like an address or a health fact.">
        <Icon name="Lock" className="size-3.5" />
      </span>
    ) : null;
  return (
    <li className="group/note py-2.5">
      {edit !== null ? (
        <div className="space-y-1.5">
          <textarea
            // biome-ignore lint/a11y/noAutofocus: opened on request
            autoFocus
            value={edit}
            maxLength={500}
            onChange={(e) => setEdit(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                save();
              } else if (e.key === "Escape") setEdit(null);
            }}
            className={`${field} min-h-16 resize-none`}
            aria-label="Note"
          />
          <div className="flex gap-1">
            <button type="button" className={btn} onClick={save}>
              Save
            </button>
            <button type="button" className={btn} onClick={() => setEdit(null)}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <p className="whitespace-pre-line text-sm">{note.text}</p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {day(note.createdAt)} · {note.by === "user" ? "written by you" : "saved by the agent"}
            </p>
          </div>
          <span className="mt-0.5 text-muted-foreground">{mark}</span>
          <span className="flex opacity-0 focus-within:opacity-100 group-hover/note:opacity-100 [@media(hover:none)_and_(pointer:coarse)]:opacity-100">
            <button
              type="button"
              className={btn}
              aria-label="Edit"
              onClick={() => setEdit(note.text)}
            >
              <Icon name="Edit" className="size-3.5" />
            </button>
            <button
              type="button"
              className={btn}
              aria-label="Delete"
              onClick={() => void act(() => rpc.call("notes.remove", { slug, id: note.id }))}
            >
              <Icon name="Trash2" className="size-3.5" />
            </button>
          </span>
        </div>
      )}
      {line}
    </li>
  );
}

function MemoryPart({ slug, name }: { slug: string; name: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const q = useRpcQuery({ contract: rpcContract, method: "notes.list", input: { slug } });
  const [text, setText] = useState("");
  const [showWorking, setShowWorking] = useState(false);
  const { act, line } = useAct();
  const data = q.data;
  const add = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== "Enter" || !text.trim()) return;
    const value = text.trim();
    void act(async () => {
      await rpc.call("notes.save", { slug, text: value });
      setText("");
    });
  };
  return (
    <div>
      <h3 className="mb-2 text-sm font-medium">What {name} remembers</h3>
      <input
        value={text}
        maxLength={500}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={add}
        placeholder="Add a note and press Enter"
        className={field}
        aria-label="Add a note"
      />
      {line}
      {data && data.used >= data.limit * 0.9 ? (
        <p className="mt-2 text-xs text-warning-text">
          Memory is almost full. The agent will merge or drop old notes.
        </p>
      ) : null}
      {data && !data.notes.length ? (
        <p className="py-6 text-center text-sm text-muted-foreground">
          Nothing yet. Tell the agent «remember…», or add a note.
        </p>
      ) : (
        <ul className="mt-1 divide-y divide-border">
          {data?.notes.map((n) => (
            <NoteRow key={n.id} slug={slug} note={n} />
          ))}
        </ul>
      )}
      <SharedMemoryLine />
      {data?.working.trim() ? (
        <div className="mt-3 rounded-lg bg-secondary/60 px-3 py-2">
          <div className="flex items-center gap-2">
            <button
              type="button"
              aria-expanded={showWorking}
              onClick={() => setShowWorking(!showWorking)}
              className="flex flex-1 items-center gap-1 text-left text-xs font-medium text-muted-foreground hover:text-foreground"
            >
              <Icon name={showWorking ? "ChevronDown" : "ChevronRight"} className="size-3" />
              Agent's working notes
            </button>
            <button
              type="button"
              className={btn}
              onClick={() => void act(() => rpc.call("notes.clearWorking", { slug }))}
            >
              Clear
            </button>
          </div>
          {showWorking ? (
            <p className="mt-1.5 whitespace-pre-line text-xs text-muted-foreground">
              {data.working}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

// ----- Settings -----------------------------------------------------------------

/** Centre square, 256 × 256, PNG data URL. */
async function squareDataUrl(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file);
  const side = Math.min(bitmap.width, bitmap.height);
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("This browser cannot read the image.");
  ctx.drawImage(
    bitmap,
    (bitmap.width - side) / 2,
    (bitmap.height - side) / 2,
    side,
    side,
    0,
    0,
    256,
    256,
  );
  return canvas.toDataURL("image/png");
}

function AvatarAndName({ agent }: { agent: AgentSummary }) {
  const rpc = useRpc<typeof rpcContract>();
  const [menu, setMenu] = useState(false);
  const [emoji, setEmoji] = useState<string | null>(null);
  const [name, setName] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const { act, line } = useAct();
  const items: MenuItem[] = [
    { label: "Upload image…", onSelect: () => fileRef.current?.click() },
    { label: "Emoji…", onSelect: () => setEmoji("") },
    {
      label: "Remove",
      disabled: !agent.avatar,
      onSelect: () => void act(() => rpc.call("avatar.clear", { slug: agent.slug })),
    },
  ];
  const upload = (e: ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = "";
    if (f)
      void act(async () =>
        rpc.call("avatar.set", { slug: agent.slug, dataUrl: await squareDataUrl(f) }),
      );
  };
  const saveName = () => {
    const v = name?.trim();
    setName(null);
    if (v && v !== agent.name)
      void act(() => rpc.call("agents.update", { slug: agent.slug, name: v }));
  };
  return (
    <Section title="Picture and name">
      <div className="flex items-center gap-4">
        <Menu open={menu} onClose={() => setMenu(false)} items={items} align="start">
          <button
            type="button"
            onClick={() => setMenu(!menu)}
            aria-label="Change the picture"
            className="rounded-full ring-offset-2 ring-offset-background hover:ring-2 hover:ring-border"
          >
            <Avatar slug={agent.slug} name={agent.name} avatar={agent.avatar} size={96} />
          </button>
        </Menu>
        <input
          ref={fileRef}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          className="hidden"
          onChange={upload}
        />
        <div className="min-w-0 flex-1 space-y-2">
          {name !== null ? (
            <input
              // biome-ignore lint/a11y/noAutofocus: opened on request
              autoFocus
              value={name}
              maxLength={80}
              onChange={(e) => setName(e.target.value)}
              onBlur={saveName}
              onKeyDown={(e) => {
                if (e.key === "Enter") saveName();
                if (e.key === "Escape") setName(null);
              }}
              className={field}
              aria-label="Name"
            />
          ) : (
            <button
              type="button"
              onClick={() => setName(agent.name)}
              className="group/name flex items-center gap-1.5 text-left text-base font-semibold"
            >
              {agent.name}
              <Icon
                name="Edit"
                className="size-3.5 text-muted-foreground opacity-0 group-hover/name:opacity-100"
              />
            </button>
          )}
          {emoji !== null ? (
            <div className="flex items-center gap-1.5">
              <input
                // biome-ignore lint/a11y/noAutofocus: opened on request
                autoFocus
                value={emoji}
                onChange={(e) => setEmoji(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && emoji.trim())
                    void act(async () => {
                      await rpc.call("agents.update", { slug: agent.slug, emoji: emoji.trim() });
                      setEmoji(null);
                    });
                  if (e.key === "Escape") setEmoji(null);
                }}
                placeholder="One emoji, then Enter"
                className={`${field} w-44`}
                aria-label="Emoji"
              />
              <button type="button" className={btn} onClick={() => setEmoji(null)}>
                Cancel
              </button>
            </div>
          ) : null}
        </div>
      </div>
      {line}
    </Section>
  );
}

function About({ slug }: { slug: string }) {
  const { data: card, isLoading } = useRpcQuery({
    contract: rpcContract,
    method: "agents.card",
    input: { slug },
  });
  if (!card)
    return (
      <p className="text-sm text-muted-foreground">{isLoading ? "Loading…" : "No agent found."}</p>
    );
  return (
    <div className="min-w-0 space-y-3 break-words [overflow-wrap:anywhere]">
      <Section title="Who">
        <p className="text-sm">{card.who || "No instruction line yet."}</p>
      </Section>
      {card.regularly.length ? (
        <Section title="Regularly">
          <ul className="list-disc space-y-0.5 pl-5 text-sm">
            {card.regularly.map((title) => (
              <li key={title}>{title}</li>
            ))}
          </ul>
        </Section>
      ) : null}
      {card.workingOn.length ? (
        <Section title="Working on">
          <ul className="list-disc space-y-0.5 pl-5 text-sm">
            {card.workingOn.map((title) => (
              <li key={title}>{title}</li>
            ))}
          </ul>
        </Section>
      ) : null}
      <Section
        title="Track record · 30 days"
        hint={card.requests ? "Counts from retained requests." : undefined}
      >
        <p className="text-sm">
          {card.requests} request{card.requests === 1 ? "" : "s"}
        </p>
        <dl className="space-y-1 text-sm">
          {card.trackRecord.map((row) => (
            <div key={row.asker} className="flex flex-wrap gap-x-2">
              <dt className="font-medium">{row.asker}</dt>
              <dd>
                {row.done} done · {row.answered} answered · {row.returned} returned
              </dd>
            </div>
          ))}
        </dl>
      </Section>
      {card.notMine.length ? (
        <Section title="Says “not mine”">
          {card.notMine.map((row, i) => (
            <p key={`${i}:${row.to}`} className="text-sm">
              {row.to ? `Returned → ${row.to}` : "Returned without a suggestion"}
            </p>
          ))}
        </Section>
      ) : null}
      <p className="text-xs text-muted-foreground">Read-only. Built from the agent’s work.</p>
    </div>
  );
}

function Instructions({ slug, name }: { slug: string; name: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const q = useRpcQuery({
    contract: rpcContract,
    method: "files.read",
    input: { slug, file: "identity" },
  });
  const [draft, setDraft] = useState<string | null>(null);
  const { act, line } = useAct();
  const n = draft === null ? 0 : chars(draft);
  const whoLength = Array.from(firstIdentityLine(draft ?? q.data?.content ?? "", name)).length;
  const save = () =>
    void act(async () => {
      if (draft === null || !q.data) return;
      const r = await rpc.call("files.write", {
        slug,
        file: "identity",
        content: draft,
        expectedSha256: q.data.sha256,
      });
      if ("conflict" in r) throw new Error("They were changed elsewhere. Cancel and edit again.");
      setDraft(null);
      await q.refetch();
    }, "Saved. The agent uses it from its next message.");
  return (
    <Section title="Instructions" hint="Who this agent is and the rules it always follows.">
      {whoLength > WHO_LINE_MAX ? (
        <p className="text-xs text-warning-text">
          The first line has {whoLength} characters. Other agents see {WHO_LINE_MAX}.
        </p>
      ) : null}
      {draft === null ? (
        <>
          <div className="max-h-[28rem] overflow-y-auto rounded-lg border border-border px-3 py-2 text-sm">
            {q.data?.content.trim() ? (
              <Markdown content={q.data.content} />
            ) : (
              <p className="text-muted-foreground">No instructions yet.</p>
            )}
          </div>
          <button type="button" className={btn} onClick={() => setDraft(q.data?.content ?? "")}>
            <Icon name="Edit" className="size-3.5" /> Edit
          </button>
        </>
      ) : (
        <>
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            className={`${field} h-[28rem] resize-y font-mono text-[13px] leading-5`}
            aria-label="Instructions"
          />
          <div className="flex items-center gap-2">
            <button type="button" className={btn} disabled={n > INSTRUCTIONS_LIMIT} onClick={save}>
              Save
            </button>
            <button type="button" className={btn} onClick={() => setDraft(null)}>
              Cancel
            </button>
            <span
              className={`ml-auto text-xs ${n > INSTRUCTIONS_LIMIT ? "text-destructive-text" : n >= INSTRUCTIONS_LIMIT * 0.9 ? "text-warning-text" : "text-muted-foreground"}`}
            >
              {fmt(n)} of {fmt(INSTRUCTIONS_LIMIT)} characters
            </span>
          </div>
        </>
      )}
      {line}
    </Section>
  );
}

function WhereItWorks({ agent }: { agent: AgentSummary }) {
  const rpc = useRpc<typeof rpcContract>();
  const [adding, setAdding] = useState("");
  const { act, line } = useAct();
  const plain = agent.bindings.map(({ label: _l, ...b }) => b);
  const save = (next: typeof plain) =>
    act(() => rpc.call("agents.update", { slug: agent.slug, bindings: next }));
  return (
    <Section title="Where it works" hint="Projects and folders its work may use.">
      {agent.bindings.length ? (
        <ul className="space-y-1.5">
          {agent.bindings.map((b, i) => (
            <li
              key={`${b.projectId ?? b.path}:${i}`}
              className="flex items-center gap-2 rounded-lg border border-border px-2.5 py-1.5"
            >
              <Icon
                name={b.projectId ? "Folder" : "FolderOpen"}
                className="size-4 shrink-0 text-muted-foreground"
              />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm">{b.label}</p>
                <input
                  defaultValue={b.note}
                  placeholder="What it is for (optional)"
                  maxLength={200}
                  onBlur={(e) => {
                    if (e.target.value !== b.note)
                      void save(
                        plain.map((x, j) => (j === i ? { ...x, note: e.target.value } : x)),
                      );
                  }}
                  className="w-full bg-transparent text-xs text-muted-foreground outline-none placeholder:text-muted-foreground/60"
                  aria-label="Note"
                />
              </div>
              {b.path ? (
                <label
                  className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground"
                  title="Its workers may change files here, merge, build and push"
                >
                  <input
                    type="checkbox"
                    checked={!!b.write}
                    onChange={(e) =>
                      void save(
                        plain.map((x, j) => (j === i ? setBindingWrite(x, e.target.checked) : x)),
                      )
                    }
                  />
                  Write
                </label>
              ) : null}
              <button
                type="button"
                className={btn}
                aria-label="Remove"
                onClick={() => void save(plain.filter((_, j) => j !== i))}
              >
                <Icon name="X" className="size-3.5" />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-muted-foreground">Nothing yet: work runs in a scratch folder.</p>
      )}
      <input
        value={adding}
        onChange={(e) => setAdding(e.target.value)}
        onKeyDown={(e) => {
          const v = adding.trim();
          if (e.key !== "Enter" || !v) return;
          const b = v.startsWith("proj_") ? { projectId: v, note: "" } : { path: v, note: "" };
          void save([...plain, b]).then(() => setAdding(""));
        }}
        placeholder="Add a folder path or project id, then Enter"
        className={field}
        aria-label="Add a folder or project"
      />
      {line}
    </Section>
  );
}

function AgentSkills({ agent }: { agent: AgentSummary }) {
  const rpc = useRpc<typeof rpcContract>();
  const [adding, setAdding] = useState("");
  const [busy, setBusy] = useState(false);
  const { act, line } = useAct();
  const add = async () => {
    const v = adding.trim();
    if (!v || busy) return;
    setBusy(true);
    const ok = await act(() => rpc.call("agents.skills.add", { slug: agent.slug, path: v }));
    setBusy(false);
    if (ok) setAdding("");
  };
  return (
    <Section
      title="Skills"
      hint="Skill folders its workers read when a task matches. Other agents do not get them."
    >
      {agent.skills.length ? (
        <ul className="space-y-1.5">
          {agent.skills.map((s) => (
            <li
              key={s.path}
              className="flex items-start gap-2 rounded-lg border border-border px-2.5 py-1.5"
            >
              <Icon name="File" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              <div className="min-w-0 flex-1">
                <p className="text-sm">{s.name}</p>
                <p className="break-words text-xs text-muted-foreground">{s.description}</p>
                <p className="break-all font-mono text-[11px] text-muted-foreground/80">{s.path}</p>
              </div>
              <button
                type="button"
                className={btn}
                aria-label={`Remove ${s.name}`}
                onClick={() =>
                  void act(() =>
                    rpc.call("agents.skills.remove", { slug: agent.slug, name: s.name }),
                  )
                }
              >
                <Icon name="X" className="size-3.5" />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-muted-foreground">No skills of its own.</p>
      )}
      <div className="flex items-center gap-2">
        <input
          value={adding}
          onChange={(e) => setAdding(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void add();
          }}
          disabled={busy}
          placeholder="Skill folder with SKILL.md"
          className={field}
          aria-label="Add a skill folder"
        />
        <button
          type="button"
          className={btn}
          disabled={busy || !adding.trim()}
          aria-label="Add the skill"
          onClick={() => void add()}
        >
          <Icon name={busy ? "Spinner" : "Plus"} className="size-3.5" />
        </button>
      </div>
      {line}
    </Section>
  );
}

/** Shown only when Hindsight is configured (7.5 item 6). */
function SharedMemorySettings({ agent }: { agent: AgentSummary }) {
  const rpc = useRpc<typeof rpcContract>();
  const [tag, setTag] = useState("");
  const { act, line } = useAct();
  const setTags = (tags: string[]) =>
    act(() => rpc.call("agents.update", { slug: agent.slug, hindsightTags: tags }));
  return (
    <Section title="Shared memory">
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={agent.hindsightSync}
          onChange={(e) =>
            void act(() =>
              rpc.call("agents.update", { slug: agent.slug, hindsightSync: e.target.checked }),
            )
          }
        />
        Copy this agent's notes to shared memory
      </label>
      <div className="flex flex-wrap items-center gap-1.5">
        {agent.hindsightTags.map((t) => (
          <span
            key={t}
            className="flex items-center gap-1 rounded-md bg-secondary px-2 py-0.5 text-xs"
          >
            {t}
            <button
              type="button"
              aria-label={`Remove ${t}`}
              onClick={() => void setTags(agent.hindsightTags.filter((x) => x !== t))}
              className="text-muted-foreground hover:text-foreground"
            >
              <Icon name="X" className="size-3" />
            </button>
          </span>
        ))}
        {agent.hindsightTags.length < 5 ? (
          <input
            value={tag}
            onChange={(e) => setTag(e.target.value)}
            onKeyDown={(e) => {
              const v = tag.trim().toLowerCase();
              if (e.key !== "Enter" || !v) return;
              void setTags([...agent.hindsightTags, v]).then(() => setTag(""));
            }}
            placeholder="topic:name, then Enter"
            className={`${field} w-44 py-0.5 text-xs`}
            aria-label="Add a topic tag"
          />
        ) : null}
      </div>
      {line}
    </Section>
  );
}

/** B-068: a status chip for a matter or a work thread. */
const STATE_CHIP: Record<string, { label: string; tone: string }> = {
  queued: { label: "waiting", tone: "bg-muted text-muted-foreground" },
  starting: { label: "working", tone: "bg-ring/15 text-ring" },
  running: { label: "working", tone: "bg-ring/15 text-ring" },
  needs_you: { label: "needs you", tone: "bg-warning/20 text-warning-text" },
  review: { label: "to check", tone: "bg-warning/20 text-warning-text" },
  done: { label: "done", tone: "bg-muted text-muted-foreground" },
  failed: { label: "failed", tone: "bg-destructive/15 text-destructive" },
  stopped: { label: "stopped", tone: "bg-muted text-muted-foreground" },
  closed: { label: "closed", tone: "bg-muted text-muted-foreground" },
};

function StateChip({ state }: { state: string }) {
  const c = STATE_CHIP[state] ?? {
    label: state.replace("_", " "),
    tone: "bg-muted text-muted-foreground",
  };
  return (
    <span className={`shrink-0 rounded-full px-1.5 text-[11px] font-medium leading-5 ${c.tone}`}>
      {c.label}
    </span>
  );
}

interface MatterItem {
  ref: string;
  title: string;
  state: string;
  threadId: string | null;
  project: string;
  at: string;
  uses: number;
  shown?: boolean;
  keep?: string;
  threadKept?: string;
  filesMissing?: boolean;
}

/** B-068: matters as compact rows: title, status, project chip, last use. */
function MatterRows({
  rows,
  onOpen,
  action,
  onAction,
  onShow,
}: {
  rows: MatterItem[];
  onOpen: (threadId: string) => void;
  action: "Archive" | "Unarchive";
  onAction: (ref: string) => void;
  /** AGT-557: puts the thread in BB's list or takes it out. */
  onShow?: (ref: string, show: boolean) => void;
}) {
  return (
    <ul className="divide-y divide-border">
      {rows.map((m) => (
        <li key={m.ref}>
          <div className="flex items-start gap-1">
            <button
              type="button"
              disabled={!m.threadId}
              onClick={() => m.threadId && onOpen(m.threadId)}
              className="flex min-w-0 flex-1 items-start gap-2 py-1.5 text-left disabled:cursor-default"
            >
              <span className="min-w-0 flex-1">
                <span className="line-clamp-2 break-words text-sm hover:underline">{m.title}</span>
                <span className="mt-0.5 flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
                  {m.project ? (
                    <span className="max-w-[10rem] truncate rounded bg-secondary px-1 leading-4">
                      {m.project}
                    </span>
                  ) : null}
                  <span>
                    {day(m.at)}
                    {m.uses > 1 ? ` · ${m.uses}×` : ""}
                  </span>
                </span>
                {m.shown && m.keep ? (
                  <span className="mt-0.5 block break-words text-xs text-muted-foreground">
                    In BB's list: {m.keep}
                  </span>
                ) : null}
              </span>
              <StateChip state={m.state} />
            </button>
            {onShow && m.threadId ? (
              <button
                type="button"
                aria-label={`${m.shown ? "Hide from BB" : "Show in BB"}: ${m.title}`}
                title={m.shown ? "Hide from BB" : "Show in BB"}
                onClick={() => onShow(m.ref, !m.shown)}
                className={`grid size-8 shrink-0 place-items-center rounded hover:bg-secondary hover:text-foreground ${m.shown ? "text-foreground" : "text-muted-foreground/50"}`}
                aria-pressed={!!m.shown}
              >
                <Icon name="agents-eye" className="size-4" />
              </button>
            ) : null}
            <button
              type="button"
              aria-label={`${action} ${m.title}`}
              title={action}
              onClick={() => onAction(m.ref)}
              className="grid size-8 shrink-0 place-items-center rounded text-muted-foreground hover:bg-secondary hover:text-foreground"
            >
              <Icon name={action === "Archive" ? "Archive" : "ArchiveRestore"} className="size-4" />
            </button>
          </div>
          {m.threadKept ? (
            <p className="pb-1 text-xs text-muted-foreground">Thread kept: {m.threadKept}.</p>
          ) : null}
          {m.filesMissing ? (
            <p className="pb-1 text-xs text-muted-foreground">
              Files from its workspace may be gone.
            </p>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

/** B-068: the Threads tab: matters, small tasks, the archive, then the user's own threads. */
function ThreadsTab({ agent }: { agent: AgentSummary }) {
  const navigate = useBbNavigate();
  const rpc = useRpc<typeof rpcContract>();
  const { act, line } = useAct();
  const [newer, setNewer] = useState<{ title: string; threadId: string | null } | null>(null);
  const q = useRpcQuery({
    contract: rpcContract,
    method: "bindings.listForAgent",
    input: { slug: agent.slug },
  });
  const [allSmall, setAllSmall] = useState(false);
  const open = q.data?.matters?.open ?? [];
  const archive = q.data?.matters?.archive ?? [];
  const small = q.data?.workers ?? { rows: [], total: 0 };
  const smallRows = allSmall ? small.rows : small.rows.slice(0, 6);
  const go = (threadId: string) => navigate.toThread(threadId);
  const setArchived = (task: string, archived: boolean) => {
    setNewer(null);
    void act(async () => {
      const result = await rpc.call("tasks.matterArchive", { slug: agent.slug, task, archived });
      if (!result.ok) setNewer(result.newer);
    });
  };
  return (
    <>
      <Section
        title="Matters"
        hint="Subjects this agent keeps coming back to. Each goes on in its own thread, out of BB's list unless you show it."
      >
        {open.length ? (
          <MatterRows
            rows={open}
            onOpen={go}
            action="Archive"
            onAction={(ref) => setArchived(ref, true)}
            onShow={(task, keep) =>
              void act(() => rpc.call("tasks.matterThread", { slug: agent.slug, task, keep }))
            }
          />
        ) : (
          <p className="text-xs text-muted-foreground">None yet.</p>
        )}
      </Section>
      {line}
      <Section title={`Small tasks${small.total ? ` · ${small.total}` : ""}`}>
        {smallRows.length ? (
          <ul className="divide-y divide-border">
            {smallRows.map((w) => (
              <li key={w.threadId}>
                <button
                  type="button"
                  onClick={() => go(w.threadId)}
                  className="flex w-full items-start gap-2 py-1.5 text-left"
                >
                  <span className="min-w-0 flex-1">
                    <span className="line-clamp-2 break-words text-sm hover:underline">
                      {w.title}
                    </span>
                    <span className="block text-xs text-muted-foreground">
                      {day(w.at)}
                      {w.routine ? " · routine" : ""}
                    </span>
                  </span>
                  <StateChip state={w.state} />
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-xs text-muted-foreground">None yet.</p>
        )}
        {small.rows.length > 6 ? (
          <button type="button" className={btn} onClick={() => setAllSmall(!allSmall)}>
            {allSmall ? "Show fewer" : `Show all ${small.rows.length}`}
          </button>
        ) : null}
        {small.total > small.rows.length && allSmall ? (
          <p className="text-xs text-muted-foreground">
            The newest {small.rows.length} of {small.total}.
          </p>
        ) : null}
      </Section>
      {archive.length ? (
        <Section title="Archive">
          <MatterRows
            rows={archive}
            onOpen={go}
            action="Unarchive"
            onAction={(ref) => setArchived(ref, false)}
          />
          {newer ? (
            <p role="status" className="text-xs text-destructive-text">
              A newer «{newer.title}» is open.
              {newer.threadId ? (
                <button
                  type="button"
                  className="ml-1 underline"
                  onClick={() => newer.threadId && go(newer.threadId)}
                >
                  Open thread
                </button>
              ) : null}
            </p>
          ) : null}
        </Section>
      ) : null}
      <ThreadsOfAgent agent={agent} />
    </>
  );
}

/** Threads bound to this agent, and projects it owns. */
function ThreadsOfAgent({ agent }: { agent: AgentSummary }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const q = useRpcQuery({
    contract: rpcContract,
    method: "bindings.listForAgent",
    input: { slug: agent.slug },
  });
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<
    Array<{ threadId: string; title: string; project: string; boundTo: string | null }>
  >([]);
  const [ownerMove, setOwnerMove] = useState<{
    projectId: string;
    name: string;
    from: string;
  } | null>(null);
  const [confirm, setConfirm] = useState<{ threadId: string; title: string; from: string } | null>(
    null,
  );
  const { act, line } = useAct();
  const bind = (threadId: string) =>
    act(async () => {
      await rpc.call("bindings.setThread", { threadId, agent: agent.slug });
      setFound([]);
      setQuery("");
      setConfirm(null);
      await q.refetch();
    });
  const threads = q.data?.threads ?? [];
  const projects = q.data?.projects ?? [];
  return (
    <Section
      title="Your threads"
      hint="Your threads about its topic. A message about one of them goes there first."
    >
      {threads.length ? (
        <ul className="divide-y divide-border">
          {threads.map((t) => (
            <li key={t.threadId} className="flex items-center gap-2 py-1.5">
              <button
                type="button"
                onClick={() => navigate.toThread(t.threadId)}
                className="min-w-0 flex-1 text-left"
              >
                <p className="truncate text-sm hover:underline">{t.title}</p>
                <p className="truncate text-xs text-muted-foreground">
                  {t.project ? `${t.project} · ` : ""}
                  {day(t.updatedAt)}
                  {t.by === "project" ? " · by project" : ""}
                  {t.by === "parent" ? " · subthread" : ""}
                  {t.trusted ? " · trusted" : ""}
                </p>
              </button>
              <button
                type="button"
                className={btn}
                aria-label={`Unbind ${t.title}`}
                onClick={() =>
                  void act(async () => {
                    await rpc.call("bindings.setThread", { threadId: t.threadId, agent: null });
                    await q.refetch();
                  })
                }
              >
                <Icon name="X" className="size-3.5" />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-muted-foreground">None yet.</p>
      )}
      <input
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== "Enter" || !query.trim()) return;
          void rpc
            .call("threads.searchBindable", { query: query.trim() })
            .then((r) => setFound(r.threads));
        }}
        placeholder="Add a thread… (type a title, then Enter)"
        className={field}
        aria-label="Add a thread"
      />
      {found.length ? (
        <ul className="rounded-lg border border-border">
          {found.slice(0, 8).map((t) => (
            <li key={t.threadId}>
              <button
                type="button"
                onClick={() =>
                  t.boundTo && t.boundTo !== agent.name
                    ? setConfirm({ threadId: t.threadId, title: t.title, from: t.boundTo })
                    : void bind(t.threadId)
                }
                className="w-full px-2.5 py-1.5 text-left hover:bg-state-hover"
              >
                <p className="truncate text-sm">{t.title}</p>
                <p className="truncate text-xs text-muted-foreground">
                  {t.project}
                  {t.boundTo ? ` · belongs to ${t.boundTo}` : ""}
                </p>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {confirm ? (
        <div className="flex items-center gap-2 text-xs">
          <span className="flex-1">
            Move «{confirm.title}» from «{confirm.from}» to «{agent.name}»?
          </span>
          <button type="button" className={btn} onClick={() => void bind(confirm.threadId)}>
            Move
          </button>
          <button type="button" className={btn} onClick={() => setConfirm(null)}>
            Cancel
          </button>
        </div>
      ) : null}
      {ownerMove ? (
        <div className="flex items-center gap-2 text-xs">
          <span className="flex-1">
            «{ownerMove.from}» owns «{ownerMove.name}» now. Move it to «{agent.name}»?
          </span>
          <button
            type="button"
            className={btn}
            onClick={() =>
              void act(async () => {
                await rpc.call("bindings.setProject", {
                  projectId: ownerMove.projectId,
                  agent: agent.slug,
                });
                setOwnerMove(null);
                await q.refetch();
              })
            }
          >
            Move
          </button>
          <button type="button" className={btn} onClick={() => setOwnerMove(null)}>
            Cancel
          </button>
        </div>
      ) : null}
      {projects.map((p) => (
        <div key={p.projectId} className="space-y-1 rounded-lg border border-border px-2.5 py-2">
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={p.owned}
              onChange={(e) =>
                void act(async () => {
                  if (e.target.checked && p.ownedBy) {
                    setOwnerMove({ projectId: p.projectId, name: p.name, from: p.ownedBy });
                    return;
                  }
                  await rpc.call("bindings.setProject", {
                    projectId: p.projectId,
                    agent: e.target.checked ? agent.slug : null,
                  });
                  await q.refetch();
                })
              }
            />
            New threads in «{p.name}» belong to this agent
          </label>
          {p.owned && p.existing > 0 ? (
            <button
              type="button"
              className={btn}
              onClick={() =>
                void act(async () => {
                  await rpc.call("bindings.setProject", {
                    projectId: p.projectId,
                    agent: agent.slug,
                    bindExisting: true,
                  });
                  await q.refetch();
                })
              }
            >
              Bind the {p.existing} existing threads too
            </button>
          ) : null}
        </div>
      ))}
      {line}
    </Section>
  );
}

function Routes({ slug }: { slug: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const q = useRpcQuery({ contract: rpcContract, method: "routes.list", input: { slug } });
  const routes = q.data?.routes ?? [];
  return (
    <Section title="Threads this agent writes to" hint="Your own threads it passed messages into.">
      {routes.length ? (
        <ul className="divide-y divide-border">
          {routes.map((r) => (
            <li key={r.key} className="flex items-center gap-2 py-1.5">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm">↗ {r.title}</p>
                <p className="truncate text-xs text-muted-foreground">
                  {r.keys.length ? `${r.keys.join(", ")} · ` : ""}
                  {r.count}× · last {day(r.lastAt)}
                </p>
              </div>
              <button
                type="button"
                className={btn}
                onClick={() =>
                  void rpc.call("routes.remove", { slug, key: r.key }).then(() => q.refetch())
                }
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-muted-foreground">None yet.</p>
      )}
    </Section>
  );
}

/** Agents whose requests count as the user's for technical work (lib/delegate.ts). */
function Delegates({ agent, others }: { agent: AgentSummary; others: readonly AgentSummary[] }) {
  const rpc = useRpc<typeof rpcContract>();
  const { act, line } = useAct();
  const save = (delegates: string[]) =>
    void act(() => rpc.call("agents.update", { slug: agent.slug, delegates }));
  const supers = agent.superDelegates ?? [];
  // Owner 02.12: a super delegate's requests count as yours in full, this agent's setup included.
  const toggleSuper = (d: string) =>
    void act(() =>
      rpc.call("agents.update", {
        slug: agent.slug,
        superDelegates: supers.includes(d) ? supers.filter((x) => x !== d) : [...supers, d],
      }),
    );
  const nameOf = (slug: string) => others.find((a) => a.slug === slug)?.name ?? slug;
  const addable = others.filter((a) => !a.archived && !agent.delegates.includes(a.slug));
  return (
    <div className="space-y-1.5 pt-2">
      <div className="text-sm">Trusted delegates</div>
      <p className="text-xs text-muted-foreground/80">
        Their requests count as yours for technical work: changing any of this agent's work, picking
        the model, saving notes, and approving builds, reloads, deploys, pushes to your own
        repositories, your VM and your BB threads. Messages to people, payments, public posts and
        forms on other sites still need your own yes. A super delegate (★) speaks for you in full
        here: it may also change this agent's routines, notes, description, settings and model.
      </p>
      {agent.delegates.length ? (
        <div className="flex flex-wrap gap-1.5">
          {agent.delegates.map((d) => (
            <span
              key={d}
              className="inline-flex max-w-full items-center gap-1 rounded-md border border-border px-2 py-0.5 text-xs"
            >
              <button
                type="button"
                className={supers.includes(d) ? "text-foreground" : "text-muted-foreground/60"}
                aria-label={`${supers.includes(d) ? "Take super-rights from" : "Give super-rights to"} ${nameOf(d)}`}
                aria-pressed={supers.includes(d)}
                title={supers.includes(d) ? "Super delegate" : "Make super delegate"}
                onClick={() => toggleSuper(d)}
              >
                {supers.includes(d) ? "★" : "☆"}
              </button>
              <span className="truncate">{nameOf(d)}</span>
              <button
                type="button"
                className="text-muted-foreground hover:text-foreground"
                aria-label={`Remove ${nameOf(d)}`}
                onClick={() => save(agent.delegates.filter((x) => x !== d))}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">None: no agent can approve for you.</p>
      )}
      {addable.length ? (
        <select
          value=""
          onChange={(e) => {
            if (e.target.value) save([...agent.delegates, e.target.value]);
          }}
          className={`${field} appearance-auto`}
          aria-label="Add a delegate"
        >
          <option value="">Add a delegate…</option>
          {addable.map((a) => (
            <option key={a.slug} value={a.slug}>
              {a.name}
            </option>
          ))}
        </select>
      ) : null}
      {line}
    </div>
  );
}

function SettingsPart({ agent }: { agent: AgentSummary }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const { data } = useAgents();
  const { act, line } = useAct();
  const sections = data?.sections ?? [];
  const section = sections.find((entry) => entry.id === agent.sectionId);
  const [configuration, setConfiguration] = useState<{
    sectionId: string;
    opener: HTMLElement;
  } | null>(null);
  const hostId = data?.primaryHostId ?? null;
  return (
    <div>
      <AvatarAndName agent={agent} />
      <Section title="Section">
        <select
          value={section?.id ?? ""}
          onChange={(e) =>
            void act(() =>
              rpc.call("agents.move", {
                slug: agent.slug,
                sectionId: e.target.value || null,
                before: null,
              }),
            )
          }
          className={`${field} appearance-auto`}
          aria-label="Section"
        >
          <option value="">Unassigned</option>
          {sections.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
        {section ? (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              aria-haspopup="dialog"
              className={`${btn} min-h-11`}
              onClick={(event) =>
                setConfiguration({ sectionId: section.id, opener: event.currentTarget })
              }
            >
              Configuration…
            </button>
            {section.communicator === agent.slug ? (
              <span className="text-xs text-muted-foreground">Communicator</span>
            ) : null}
          </div>
        ) : null}
        {configuration ? (
          <CircleConfiguration {...configuration} onClose={() => setConfiguration(null)} />
        ) : null}
      </Section>
      <Section title="Models" hint="A new front-desk provider starts a new conversation session.">
        <div className="flex flex-col gap-3">
          <ModelRow
            label="Front desk"
            hint={agent.defaultModelWhy ?? "Reads your messages."}
            own={agent.ownModel}
            value={agent.defaultModel}
            hostId={hostId}
            onPick={(v) =>
              void act(() =>
                rpc.call("agents.update", {
                  slug: agent.slug,
                  model: { provider: v.providerId, model: v.model, reasoning: v.reasoningLevel },
                }),
              )
            }
            onDefault={() =>
              void act(() => rpc.call("agents.update", { slug: agent.slug, model: null }))
            }
          />
          <ModelRow
            label="Workers"
            hint="Default for the work this agent starts; the chat's model menu changes the same setting. Routing and a model named for a task can override it."
            own={agent.ownWorkerModel}
            value={agent.workerModel}
            hostId={hostId}
            onPick={(v) =>
              void act(() =>
                rpc.call("agents.update", {
                  slug: agent.slug,
                  workerModel: {
                    provider: v.providerId,
                    model: v.model,
                    reasoning: v.reasoningLevel,
                  },
                }),
              )
            }
            onDefault={() =>
              void act(() => rpc.call("agents.update", { slug: agent.slug, workerModel: null }))
            }
          />
          <label className="flex items-center justify-between gap-3 text-sm">
            <span className="flex flex-col">
              <span>Parallel workers</span>
              <span className="text-xs text-muted-foreground">
                Work this agent or other agents start waits above this number. Your own messages
                always start at once.
              </span>
            </span>
            <select
              value={agent.maxWorkers ?? ""}
              onChange={(e) =>
                void act(() =>
                  rpc.call("agents.update", {
                    slug: agent.slug,
                    maxWorkers: e.target.value ? Number(e.target.value) : null,
                  }),
                )
              }
              className={`${field} w-auto appearance-auto`}
              aria-label="Parallel workers"
            >
              <option value="">
                Default ({agent.maxWorkers === null ? agent.workerLimit : "plugin"})
              </option>
              {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
        </div>
      </Section>
      <Instructions slug={agent.slug} name={agent.name} />
      <WhereItWorks agent={agent} />
      <Section
        title="Other agents"
        hint="Agents can ask each other. A request from an agent stands in for your permission only if you name it a delegate below."
      >
        {(["mayAsk", "mayBeAsked"] as const).map((k) => (
          <label key={k} className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={agent[k]}
              onChange={(e) =>
                void act(() =>
                  rpc.call("agents.update", { slug: agent.slug, [k]: e.target.checked }),
                )
              }
            />
            {k === "mayAsk" ? "May ask other agents" : "May be asked by other agents"}
          </label>
        ))}
        <Delegates
          agent={agent}
          others={(data?.agents ?? []).filter((a) => a.slug !== agent.slug)}
        />
      </Section>
      <Section title="Advanced">
        <div className="space-y-2">
          <div>
            <button
              type="button"
              className={btn}
              disabled={agent.archived}
              onClick={() =>
                void act(async () => {
                  const r = await rpc.call("agent.reset", { slug: agent.slug });
                  if (!r.cleared) throw new Error(`Not now: ${r.reason ?? "the agent is busy"}.`);
                }, "A fresh session starts with the next message.")
              }
            >
              Start a fresh session
            </button>
            <p className="px-2 text-xs text-muted-foreground/80">
              The agent keeps its instructions, memory and the recent chat.
            </p>
          </div>
          {agent.archived ? (
            <button
              type="button"
              className={btn}
              onClick={() =>
                void act(() => rpc.call("agents.unarchive", { slug: agent.slug }), "Restored.")
              }
            >
              Restore agent
            </button>
          ) : null}
          <DeleteAgent agent={agent} />
          {agent.archived ? null : (
            // AGT-133: one switch stops this agent's routines, probes and new work.
            <button
              type="button"
              className={btn}
              onClick={() =>
                void act(
                  () => rpc.call("agents.pause", { slug: agent.slug, on: !agent.paused }),
                  agent.paused ? "Resumed." : "Paused: no routine, probe or new work starts.",
                )
              }
            >
              {agent.paused ? "Resume routines and work" : "Pause routines and work"}
            </button>
          )}
          {agent.archived ? null : (
            <button
              type="button"
              className={`${btn} hover:text-destructive-text`}
              onClick={() =>
                void act(async () => {
                  const r = await rpc.call("agents.archive", { slug: agent.slug });
                  if (r.kept.length)
                    throw new Error(
                      `Archived. Kept: ${r.kept.map((k) => `${k.title} (${k.reason})`).join("; ")}`,
                    );
                }, "Archived.")
              }
            >
              Archive agent
            </button>
          )}
          {data?.diagnostics && agent.hasFrontDesk ? (
            <button
              type="button"
              className={btn}
              onClick={() =>
                navigate.toPluginPanel(PANEL_ID, { subPath: `${agent.slug}/diagnostics` })
              }
            >
              Open the raw dispatcher thread
            </button>
          ) : null}
          {line}
        </div>
      </Section>
    </div>
  );
}

// ----- the tab ------------------------------------------------------------------------

export function AgentTab({ subPath }: { subPath: string }) {
  const { data } = useAgents();
  // The same agent the page and its header show; none on the panel root (the
  // house), where this tab asks to open an agent.
  const agent = useCurrentAgent(subPath.split("/")[0] ?? "");
  const slug = agent?.slug ?? "";
  const part = usePanelPart(slug);
  const top = topTabOf(part);
  const lastSettings = useLastSettingsPart(slug);
  if (!agent)
    return (
      <p className="p-4 text-sm text-muted-foreground">
        Open an agent to see its stars, artifacts and settings.
      </p>
    );
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-3 px-4 pb-3 pt-4">
        <button type="button" onClick={() => setPanelPart(slug, "settings")} aria-label="Settings">
          <Avatar slug={agent.slug} name={agent.name} avatar={agent.avatar} size={72} />
        </button>
        <div className="min-w-0 flex-1">
          <p className="truncate text-base font-semibold">{agent.name}</p>
          {agent.role ? (
            <p className="line-clamp-2 text-xs text-muted-foreground">{agent.role}</p>
          ) : null}
          <p className="mt-0.5 text-xs text-muted-foreground">
            Front desk: {modelName(agent.defaultModel.model)} · {agent.defaultModel.reasoningLevel}
          </p>
        </div>
      </div>
      <div
        // Icons only where five labels and icons fit (container ≥ 28rem).
        className="@container mx-4 grid grid-cols-5 gap-0.5 rounded-lg bg-secondary p-0.5"
        role="tablist"
        aria-label="Agent"
      >
        {TOP_TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={top === t.id}
            onClick={() => {
              // Settings reopens on the sub-tab last shown, General at first.
              if (t.id !== top) setPanelPart(slug, t.id === "settings" ? lastSettings : t.id);
            }}
            title={t.id === "routines" ? routinesLabel(agent.routines) : t.label}
            className={`flex min-w-0 items-center justify-center gap-1 rounded-md px-1 py-1 text-xs font-medium transition-colors ${top === t.id ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"}`}
          >
            <Icon
              name={PARTS[t.id].icon}
              fallback={PARTS[t.id].fallback}
              className="hidden size-3.5 shrink-0 @md:block"
            />
            <span className="truncate">{t.label}</span>
            {t.id === "routines" && agent.routines ? (
              <span className="text-[10px] tabular-nums opacity-70">{agent.routines}</span>
            ) : null}
          </button>
        ))}
      </div>
      {top === "settings" ? (
        <div className="mx-4 mt-2 flex flex-wrap gap-1" role="tablist" aria-label="Settings">
          {SETTINGS_TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={part === t.id}
              onClick={() => setPanelPart(slug, t.id)}
              className={`flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs transition-colors ${part === t.id ? "bg-secondary text-foreground" : "text-muted-foreground hover:text-foreground"}`}
            >
              {t.id === "settings" ? null : (
                <Icon
                  name={PARTS[t.id].icon}
                  fallback={PARTS[t.id].fallback}
                  className="size-3.5"
                />
              )}
              {t.label}
            </button>
          ))}
        </div>
      ) : null}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {part === "about" ? <About slug={slug} /> : null}
        {part === "files" ? <FilesPart slug={slug} /> : null}
        {part === "starred" ? <StarredPart slug={slug} /> : null}
        {part === "memory" ? (
          <>
            <MemoryPart slug={slug} name={agent.name} />
            {data?.hindsight && data.hindsight !== "off" ? (
              <SharedMemorySettings agent={agent} />
            ) : null}
          </>
        ) : null}
        {part === "skills" ? <AgentSkills agent={agent} /> : null}
        {part === "threads" ? (
          <>
            <ThreadsTab agent={agent} />
            <Routes slug={slug} />
          </>
        ) : null}
        {part === "routines" ? <RoutinesPart slug={slug} name={agent.name} /> : null}
        {part === "settings" ? <SettingsPart agent={agent} /> : null}
      </div>
    </div>
  );
}
