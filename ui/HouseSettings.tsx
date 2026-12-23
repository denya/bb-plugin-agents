// AGT-627: the overview's small settings: the lists across agents, and the two
// stops. A menu on a wide screen, a bottom sheet on a phone (the menu an agent's
// long press opens). A stop takes two taps: the first says, in place, what stops.

import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/ui/icon";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu.tsx";
import { PARTS } from "../lib/agentNav.ts";
import { type StopRow, stopRows } from "../lib/houseView.ts";

/** BB's page with this plugin's settings, where «Routines» lists every agent's (app.tsx). */
const SETTINGS_ROUTE = "/settings/plugins/agents";

// The SDK has no call for it: the app's own route, as a task card opens its task (ui/Vis.tsx).
function openPluginSettings(): void {
  window.history.pushState({}, "", SETTINGS_ROUTE);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

// A menu item that is a small button at the end of its row, not the whole row.
const small = "w-auto shrink-0 rounded-md px-2 font-medium pointer-coarse:min-h-10";
const danger =
  "text-destructive-text focus:text-destructive-text data-[last-hovered]:text-destructive-text";

function Stop({
  row,
  armed,
  onArm,
  onSet,
}: {
  row: StopRow;
  armed: boolean;
  onArm: (armed: boolean) => void;
  /** true stops, false starts again. */
  onSet: (stop: boolean) => void;
}) {
  const cancel = useRef<HTMLDivElement>(null);
  // The button that asked is gone: the keyboard goes on from the safe one.
  useEffect(() => {
    if (armed) cancel.current?.focus();
  }, [armed]);
  if (armed && row.on)
    return (
      <div className="px-2 py-1 text-xs">
        <p className="break-words leading-5">{row.asks}</p>
        {/* Cancel stands where the first tap was: a double tap stops nothing. */}
        <div className="flex justify-end gap-1">
          <DropdownMenuItem
            className={`${small} ${danger}`}
            onSelect={(e) => {
              e.preventDefault();
              onArm(false);
              onSet(true);
            }}
          >
            {row.confirm}
          </DropdownMenuItem>
          <DropdownMenuItem
            ref={cancel}
            className={small}
            onSelect={(e) => {
              e.preventDefault();
              onArm(false);
            }}
          >
            Cancel
          </DropdownMenuItem>
        </div>
      </div>
    );
  return (
    <div className="flex items-center gap-2 px-2 text-xs">
      <span className="min-w-0 flex-1 break-words">{row.state}</span>
      <DropdownMenuItem
        className={small}
        // The sheet stays open: the row then shows the new state.
        onSelect={(e) => {
          e.preventDefault();
          if (row.on) onArm(true);
          else onSet(false);
        }}
      >
        {row.button}
      </DropdownMenuItem>
    </div>
  );
}

export function HouseSettings({
  buttonClass,
  probesStopped,
  activeProbes,
  housePaused,
  stopProbes,
  pauseAll,
  onThreads,
  onSaved,
}: {
  buttonClass: string;
  probesStopped: boolean;
  activeProbes: number;
  housePaused: string | null;
  stopProbes: (on: boolean) => void;
  pauseAll: (on: boolean) => void;
  onThreads: () => void;
  onSaved: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [armed, setArmed] = useState<StopRow["id"] | null>(null);
  return (
    <DropdownMenu
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setArmed(null);
      }}
    >
      <DropdownMenuTrigger asChild>
        <button type="button" aria-label="Settings" title="Settings" className={buttonClass}>
          <Icon name="SlidersHorizontal" fallback="Settings" className="size-4" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" mobileTitle="Agents · settings" className="w-72">
        <DropdownMenuLabel>Agents · settings</DropdownMenuLabel>
        <DropdownMenuItem onSelect={openPluginSettings}>
          <Icon name={PARTS.routines.icon} fallback={PARTS.routines.fallback} />
          All routines
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onThreads}>
          <Icon name="MessagesSquare" fallback="MessageSquare" />
          All threads
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onSaved}>
          <Icon name="Star" />
          Saved
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>Stops</DropdownMenuLabel>
        {stopRows({ probesStopped, activeProbes, housePaused }).map((row) => (
          <Stop
            key={row.id}
            row={row}
            armed={armed === row.id}
            onArm={(on) => setArmed(on ? row.id : null)}
            onSet={row.id === "probes" ? stopProbes : pauseAll}
          />
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
