import { Icon } from "@/components/ui/icon";
import { type ActivityCounts, worksNow } from "../lib/activity.ts";

/**
 * AGT-637: the chat's spinner in an agent's row while it works. The place is
 * kept when it rests, so the name and the time never move. The avatar's label
 * already tells a screen reader what goes on.
 */
export function WorkingMark({ activity }: { activity: ActivityCounts }) {
  return (
    <span
      aria-hidden="true"
      className="flex size-4 shrink-0 items-center justify-center self-center"
    >
      {worksNow(activity) ? <WorkingSpinner /> : null}
    </span>
  );
}

export function WorkingSpinner() {
  return (
    <Icon
      name="Spinner"
      className="size-4 shrink-0 animate-spin text-(--timeline-accent) motion-reduce:animate-none"
    />
  );
}
