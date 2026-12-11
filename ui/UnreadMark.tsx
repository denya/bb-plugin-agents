// An agent row's unread mark: BB's own unread glyph (the blue dot of its
// thread list) and how many messages wait unread in the agent's chat.

import { experimental_ThreadStatusGlyph as ThreadStatusGlyph } from "@get-bb/plugin-sdk/app";
import { unreadMark } from "../lib/homeAgent.ts";

export function UnreadMark({ unreadCount }: { unreadCount: number }) {
  const mark = unreadMark({ unreadCount });
  if (!mark) return null;
  return (
    <span className="flex shrink-0 items-center gap-1" title={mark.label}>
      <ThreadStatusGlyph indicator="unread-success" size="compact" />
      <span className="text-[10.5px] font-medium tabular-nums leading-4 text-ring">
        {mark.count}
        <span className="sr-only"> unread</span>
      </span>
    </span>
  );
}
