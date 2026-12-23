// AGT-627: a stand-in for the list of all threads, until its own change is merged.

import { Icon } from "@/components/ui/icon";

export function AllThreads({ onBack }: { onBack: () => void }) {
  return (
    <section aria-label="All threads" className="px-2">
      <div className="flex min-w-0 items-center gap-2 pb-2">
        <button
          type="button"
          onClick={onBack}
          className="flex min-h-8 shrink-0 items-center gap-1 rounded-md px-1.5 text-sm text-muted-foreground hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-10"
        >
          <Icon name="ChevronLeft" className="size-4" />
          Agents
        </button>
        <h2 className="min-w-0 truncate text-sm font-medium">All threads</h2>
      </div>
      <p className="px-1 text-xs text-muted-foreground">Loading…</p>
    </section>
  );
}
