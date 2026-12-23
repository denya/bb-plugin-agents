// AGT-637: the reply chain in the chat. An answer names the message it answers
// in one quiet line above its text; the answered message links to its newest
// answer. Both jump there (AgentChat `jumpTo`, which loads an older page).
// The pairs come with the page (lib/replyChain.ts).

import { createContext, useContext } from "react";
import { Icon } from "@/components/ui/icon";
import type { ReplyChain } from "../lib/replyChain.ts";
import { inlineTasks, plainText } from "./Vis.tsx";

/** Scrolls to an entry and highlights it. */
export const JumpTo = createContext<(entryId: string) => void>(() => undefined);

/** Under a finger the target is 44 px high while the line keeps its height. */
const TOUCH =
  "[@media(hover:none)_and_(pointer:coarse)]:relative [@media(hover:none)_and_(pointer:coarse)]:after:absolute [@media(hover:none)_and_(pointer:coarse)]:after:-inset-y-2.5 [@media(hover:none)_and_(pointer:coarse)]:after:inset-x-0";

/** «↵ first words of the answered message», above the text of an answer. */
export function AnswersLine({ chain }: { chain: ReplyChain | undefined }) {
  const jump = useContext(JumpTo);
  const to = chain?.to;
  if (!to) return null;
  const words = inlineTasks(plainText(to.text)).replace(/\s+/g, " ").trim() || "earlier message";
  return (
    <button
      type="button"
      data-chain-to={to.id}
      title="Show the message this answers"
      aria-label={`In reply to: ${words}. Show the message`}
      onClick={() => jump(to.id)}
      className={`flex h-6 max-w-full min-w-0 items-center gap-1.5 rounded text-left text-xs text-muted-foreground hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${TOUCH}`}
    >
      <Icon name="CornerDownLeft" className="size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 truncate">{words}</span>
    </button>
  );
}

/** «Answer ↓» or «3 answers ↓» on the line of the answered message. */
export function AnswerLink({ chain }: { chain: ReplyChain | undefined }) {
  const jump = useContext(JumpTo);
  const from = chain?.from;
  if (!from) return null;
  const label = from.count > 1 ? `${from.count} answers` : "Answer";
  return (
    <button
      type="button"
      data-chain-from={from.id}
      title={from.count > 1 ? "Show the newest answer" : "Show the answer"}
      aria-label={from.count > 1 ? `${label}. Show the newest` : "Show the answer"}
      onClick={() => jump(from.id)}
      className={`inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap rounded hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${TOUCH}`}
    >
      {label}
      <Icon name="ArrowDown" className="size-3 shrink-0" aria-hidden />
    </button>
  );
}
