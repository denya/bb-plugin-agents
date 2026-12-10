// AGT-496 (D-097): a question with answer buttons. A tap posts to the plugin's
// local HTTP route (never an RPC): one tap per card, on any device.
// AGT-504 (D-100): a worker's question also takes a typed answer in the card's
// own field (no options: the field alone); it goes to the work by id, like a tap.
// AGT-506: every open card has ✕ «Don't answer» and «Later»; a put-off card
// shows until when, and its buttons still work.
import { useState } from "react";
import { Button } from "@/components/ui/button";
import type { chatLabels } from "../lib/language.ts";
import type { ChoiceView } from "../lib/types.ts";
import { timeLabel } from "./format.ts";

type Labels = ReturnType<typeof chatLabels>["choice"];

type Pick = number | { text: string } | "dismiss" | "later";

/** A tap on an option, a typed answer (AGT-504), or ✕ «dismiss» / «later» (AGT-506). */
export async function postTap(
  slug: string,
  choiceId: string,
  pick: Pick,
): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch("/api/v1/plugins/agents/http/choice", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(
      typeof pick === "number"
        ? { slug, choiceId, option: pick }
        : typeof pick === "string"
          ? { slug, choiceId, act: pick }
          : { slug, choiceId, ...pick },
    ),
  });
  const body = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
  return { ok: res.ok && !!body?.ok, ...(body?.error ? { error: body.error } : {}) };
}

export function ChoiceCard({
  slug,
  choice,
  labels,
  showQuestion,
  onOther,
  onError,
}: {
  slug: string;
  choice: ChoiceView;
  labels: Labels;
  /** The entry above does not show the question text itself. */
  showQuestion: boolean;
  /** «Other…»: a typed reply to this card (a desk's own card). */
  onOther: () => void;
  onError: (text: string) => void;
}) {
  const [busy, setBusy] = useState<number | "dismiss" | "later" | null>(null);
  const [writing, setWriting] = useState(false);
  const [text, setText] = useState("");
  const open = choice.state === "open" && busy === null;
  const picked =
    choice.chosen && choice.chosen.option >= 0 ? choice.options[choice.chosen.option] : undefined;
  // AGT-504 4.5: a card shown here for another agent's question answers to that agent.
  const owner = choice.owner ?? slug;
  // AGT-506: put off until then; the buttons still work.
  const later =
    choice.state === "open" && !!choice.laterUntil && Date.parse(choice.laterUntil) > Date.now();
  const send = async (pick: Pick) => {
    setBusy(typeof pick === "number" || typeof pick === "string" ? pick : -1);
    try {
      const out = await postTap(owner, choice.id, pick);
      if (!out.ok) onError(out.error ?? labels.taken);
      else if (typeof pick === "object") setText("");
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };
  const field = choice.typed && (writing || choice.options.length === 0);
  const tapTarget = "[@media(pointer:coarse)]:min-h-11";
  const isOpen = choice.state === "open";
  // AGT-506: with nothing to show above the buttons, ✕ sits at the end of their
  // row instead of a row of its own (an empty band at the card's top).
  const headRow = !!choice.head || (isOpen && (showQuestion || later));
  const dismissButton = (
    <Button
      size="icon"
      variant="ghost"
      // Negative margins: the 32/44 px tap target does not make the head row taller.
      className={`${headRow ? "-my-1.5 [@media(pointer:coarse)]:-my-3" : "-mr-2"} size-8 shrink-0 text-muted-foreground [@media(pointer:coarse)]:size-11`}
      aria-label={labels.dismiss}
      disabled={!open}
      onClick={() => void send("dismiss")}
    >
      ✕
    </Button>
  );
  return (
    <div
      className="mt-1 flex max-w-full flex-col gap-2 rounded-lg border border-border px-3 py-2 text-sm"
      data-choice={choice.id}
    >
      {headRow ? (
        <div className="-mr-2 -mt-1 flex min-w-0 items-start gap-2">
          <div className="min-w-0 flex-1 pt-1">
            {choice.head ? (
              <div
                className={`truncate text-xs font-medium ${isOpen ? "text-warning-text" : "text-muted-foreground"}`}
              >
                {choice.head}
              </div>
            ) : null}
            {isOpen && showQuestion ? (
              <div className="whitespace-pre-wrap break-words">{choice.question}</div>
            ) : null}
            {later ? (
              <div className="text-xs text-muted-foreground">
                {labels.laterUntil(timeLabel(choice.laterUntil ?? ""))}
              </div>
            ) : null}
          </div>
          {isOpen ? dismissButton : null}
        </div>
      ) : null}
      {!isOpen && showQuestion ? (
        <div className="whitespace-pre-wrap break-words">{choice.question}</div>
      ) : null}
      {choice.action ? (
        <div className="break-words text-sm text-foreground">
          <span className="text-xs text-muted-foreground">{labels.action}</span> {choice.action}
        </div>
      ) : null}
      {isOpen ? (
        <>
          <div className="flex min-w-0 items-start gap-2">
            {/* Without a head row the ✕ sits to the right of the buttons, so on a
              phone it never wraps onto a row of its own (AGT-506). */}
            <div className="flex min-w-0 flex-1 flex-wrap gap-2">
              {choice.options.map((o, i) => (
                <Button
                  key={i}
                  size="sm"
                  variant={o.consent || i === 0 ? "default" : "outline"}
                  // A long label wraps: the button grows with it (size sm is a fixed h-8).
                  className={`h-auto min-h-9 max-w-full whitespace-normal break-words py-2 text-left ${tapTarget}`}
                  disabled={!open}
                  onClick={() => void send(i)}
                >
                  {o.label}
                </Button>
              ))}
              {field ? null : (
                <Button
                  size="sm"
                  variant="ghost"
                  className={`min-h-9 ${tapTarget}`}
                  disabled={!open}
                  onClick={() => (choice.typed ? setWriting(true) : onOther())}
                >
                  {choice.options.length ? labels.other : labels.reply}
                </Button>
              )}
              {later ? null : (
                <Button
                  size="sm"
                  variant="ghost"
                  className={`min-h-9 text-muted-foreground ${tapTarget}`}
                  disabled={!open}
                  onClick={() => void send("later")}
                >
                  {labels.later}
                </Button>
              )}
            </div>
            {headRow ? null : dismissButton}
          </div>
          {field ? (
            <form
              className="flex min-w-0 items-end gap-2"
              onSubmit={(ev) => {
                ev.preventDefault();
                if (text.trim()) void send({ text: text.trim() });
              }}
            >
              <textarea
                // biome-ignore lint/a11y/noAutofocus: opened by the user's own tap on «Other…»
                autoFocus={writing}
                rows={1}
                value={text}
                maxLength={4000}
                disabled={!open}
                placeholder={labels.placeholder}
                aria-label={labels.placeholder}
                onChange={(ev) => setText(ev.target.value)}
                onKeyDown={(ev) => {
                  if (ev.key === "Enter" && !ev.shiftKey && !ev.nativeEvent.isComposing) {
                    ev.preventDefault();
                    if (text.trim()) void send({ text: text.trim() });
                  }
                }}
                className={`min-h-9 min-w-0 flex-1 resize-none rounded-md border border-input bg-transparent px-2 py-1.5 text-base outline-none focus-visible:ring-2 focus-visible:ring-ring sm:text-sm ${tapTarget}`}
              />
              <Button
                type="submit"
                size="sm"
                className={`min-h-9 shrink-0 ${tapTarget}`}
                disabled={!open || !text.trim()}
              >
                {labels.send}
              </Button>
            </form>
          ) : null}
        </>
      ) : (
        <div className="break-words text-xs text-muted-foreground">
          {choice.state === "chosen" && picked
            ? `${labels.chosen(picked.label)} · ${timeLabel(choice.chosen?.at ?? "")}`
            : choice.state === "dismissed"
              ? labels.dismissed
              : choice.state === "answered-in-text"
                ? choice.text
                  ? `${labels.answered(choice.text.length > 200 ? `${choice.text.slice(0, 200)}…` : choice.text)} · ${timeLabel(choice.chosen?.at ?? "")}`
                  : labels.text
                : choice.closedBy?.how === "work"
                  ? labels.work
                  : labels.closed}
        </div>
      )}
    </div>
  );
}
