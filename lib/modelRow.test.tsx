// AGT-310 test 14: the agent's two model rows. "Use the plugin default" shows
// only for a setting of the agent's own and clears only that row.
import { expect, test } from "bun:test";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ModelRow } from "../ui/AgentPanel.tsx";

const value = { providerId: "acp-antigravity", model: "gemini-4-neon", reasoningLevel: "high" };

/** The elements of a rendered tree, depth first. */
function elements(node: ReactNode): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement(node)) return [];
  const el = node as ReactElement<Record<string, unknown>>;
  return [el, ...elements(el.props.children as ReactNode)];
}

test("14: the default button only when set; it clears only its own row", () => {
  const calls: string[] = [];
  const row = (label: string, own: boolean) =>
    ModelRow({
      label,
      hint: "h",
      own,
      value,
      hostId: null,
      onPick: () => calls.push(`${label}:pick`),
      onDefault: () => calls.push(`${label}:default`),
    });
  const unset = renderToStaticMarkup(row("Workers", false));
  expect(unset).not.toContain("Use the plugin default");
  expect(unset).toContain("plugin default");
  const set = row("Workers", true);
  expect(renderToStaticMarkup(set)).toContain("Use the plugin default");
  const click = (tree: ReactNode) => {
    const button = elements(tree).find((e) => e.type === "button");
    if (!button) throw new Error("no button");
    (button.props.onClick as () => void)();
  };
  click(set);
  click(row("Front desk", true));
  expect(calls).toEqual(["Workers:default", "Front desk:default"]);
  // Below 400 px the row stacks; from 400 px it is one line.
  expect(renderToStaticMarkup(set)).toContain("flex-col");
  expect(renderToStaticMarkup(set)).toContain("min-[400px]:flex-row");
});
