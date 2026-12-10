// AGT-496 (D-097): a question with answer buttons. A tap posts to the plugin's
// local HTTP route (never an RPC): one tap per card, on any device.
import { useState } from "react";
import { Button } from "@/components/ui/button";
import type { chatLabels } from "../lib/language.ts";
import type { ChoiceView } from "../lib/types.ts";
import { timeLabel } from "./format.ts";

type Labels = ReturnType<typeof chatLabels>["choice"];

export async function postTap(
  slug: string,
  choiceId: string,
  option: number,
): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch("/api/v1/plugins/agents/http/choice", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ slug, choiceId, option }),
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
  /** «Other…»: a typed reply to this card. */
  onOther: () => void;
  onError: (text: string) => void;
}) {
  const [busy, setBusy] = useState<number | null>(null);
  const open = choice.state === "open" && busy === null;
  const picked = choice.chosen ? choice.options[choice.chosen.option] : undefined;
  const tap = async (i: number) => {
    setBusy(i);
    try {
      const out = await postTap(slug, choice.id, i);
      if (!out.ok) onError(out.error ?? labels.taken);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };
  return (
    <div
      className="mt-1 flex max-w-full flex-col gap-2 rounded-lg border border-border px-3 py-2 text-sm"
      data-choice={choice.id}
    >
      {showQuestion ? (
        <div className="whitespace-pre-wrap break-words">{choice.question}</div>
      ) : null}
      {choice.action ? (
        <div className="break-words text-sm text-foreground">
          <span className="text-xs text-muted-foreground">{labels.action}</span> {choice.action}
        </div>
      ) : null}
      {choice.state === "open" ? (
        <div className="flex flex-wrap gap-2">
          {choice.options.map((o, i) => (
            <Button
              key={i}
              size="sm"
              variant={o.consent || i === 0 ? "default" : "outline"}
              // A long label wraps: the button grows with it (size sm is a fixed h-8).
              className="h-auto min-h-9 max-w-full whitespace-normal break-words py-2 text-left [@media(pointer:coarse)]:min-h-11"
              disabled={!open}
              onClick={() => void tap(i)}
            >
              {o.label}
            </Button>
          ))}
          <Button
            size="sm"
            variant="ghost"
            className="min-h-9 [@media(pointer:coarse)]:min-h-11"
            disabled={!open}
            onClick={onOther}
          >
            {labels.other}
          </Button>
        </div>
      ) : (
        <div className="text-xs text-muted-foreground">
          {choice.state === "chosen" && picked
            ? `${labels.chosen(picked.label)} · ${timeLabel(choice.chosen?.at ?? "")}`
            : choice.state === "answered-in-text"
              ? labels.text
              : labels.closed}
        </div>
      )}
    </div>
  );
}
