// AGT-627: all agents' starred messages and results in one list, in place of the
// overview's agents. The cards are the ones of an agent's «Starred» part;
// «Open in chat» goes to that agent's chat.

import { useBbNavigate, experimental_useRpcQuery as useRpcQuery } from "@get-bb/plugin-sdk/app";
import { useState } from "react";
import { rpcContract } from "../contract.ts";
import { ImageViewer, StarCard } from "./AgentPanel.tsx";
import { HouseView } from "./AllThreads.tsx";
import { PANEL_ID } from "./shared.ts";

export function AllStarred({ onBack }: { onBack: () => void }) {
  const navigate = useBbNavigate();
  const q = useRpcQuery({ contract: rpcContract, method: "stars.all", input: null });
  const [open, setOpen] = useState<string | null>(null);
  const [viewer, setViewer] = useState<string | null>(null);
  const items = q.data?.items;
  return (
    // With an image open, Escape closes the image and not the list.
    <HouseView title="Saved" onBack={viewer ? () => setViewer(null) : onBack}>
      {q.error ? (
        <p role="alert" className="px-3 pt-2 text-xs text-destructive-text">
          The saved items could not be read{items ? ": the list may be out of date" : ""}.
        </p>
      ) : null}
      {!items ? (
        q.error ? null : (
          <p className="px-3 pt-2 text-xs text-muted-foreground">Loading…</p>
        )
      ) : items.length === 0 ? (
        <p className="py-6 text-center text-sm text-muted-foreground">
          Nothing saved yet. Star a message or a result to keep it here.
        </p>
      ) : (
        <ul className="space-y-1">
          {items.map((s) => {
            // Agents reuse the same entry ids: a row is the agent's and the key.
            const id = `${s.slug}:${s.key}`;
            return (
              <StarCard
                key={id}
                slug={s.slug}
                star={s}
                agent={s.agent}
                open={open === id}
                onToggle={() => setOpen(open === id ? null : id)}
                onImage={setViewer}
                onJump={() => navigate.toPluginPanel(PANEL_ID, { subPath: s.slug })}
              />
            );
          })}
        </ul>
      )}
      {viewer ? <ImageViewer src={viewer} onClose={() => setViewer(null)} /> : null}
    </HouseView>
  );
}
