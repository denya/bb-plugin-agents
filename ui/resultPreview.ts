export type ResultCut = {
  bottom: number;
  firstHidden: HTMLElement;
  hidden: HTMLElement[];
  paragraph?: { node: HTMLElement; text: string };
};

const PREVIEW_LINES = 36;
const PREVIEW_VIEWPORT_SHARE = 1.65;

function blockChildren(node: Element): HTMLElement[] {
  return Array.from(node.children).filter(
    (child): child is HTMLElement =>
      child instanceof HTMLElement && child.getClientRects().length > 0,
  );
}

// shortcut: keep paragraphs with controls whole until their visible links can keep native semantics.
// Get the visible text of a partially shown paragraph without changing the Markdown DOM.
function paragraphCut(node: HTMLElement, limit: number) {
  if (
    node.tagName !== "P" ||
    node.querySelector(
      "a, button, input, select, textarea, iframe, img, svg, [tabindex], [contenteditable]",
    )
  )
    return;
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  range.setStart(node, 0);
  let text = walker.nextNode();
  let bottom = node.getBoundingClientRect().top;
  let prefix = "";
  while (text instanceof Text) {
    range.setEnd(text, text.length);
    let rects = Array.from(range.getClientRects());
    if (rects.some((rect) => rect.bottom > limit)) {
      let start = 0;
      let end = text.length;
      while (start < end) {
        const mid = Math.ceil((start + end) / 2);
        range.setEnd(text, mid);
        if (Array.from(range.getClientRects()).some((rect) => rect.bottom > limit)) end = mid - 1;
        else start = mid;
      }
      range.setEnd(text, start);
      rects = Array.from(range.getClientRects());
    }
    prefix = range.toString();
    for (const rect of rects) bottom = Math.max(bottom, rect.bottom);
    if (range.endOffset < text.length) break;
    text = walker.nextNode();
  }
  return prefix.trim() ? { bottom, paragraph: { node, text: prefix } } : undefined;
}

export function resolveLineHeight(lineHeight: string, fontSize: string): number {
  const parsed = Number.parseFloat(lineHeight);
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  const size = Number.parseFloat(fontSize);
  return Number.isFinite(size) && size > 0 ? size * 1.4 : 20;
}

export function measureResultCut(
  content: HTMLElement,
  viewportHeight: number,
): ResultCut | undefined {
  const box = content.getBoundingClientRect();
  const style = getComputedStyle(content);
  const line = resolveLineHeight(style.lineHeight, style.fontSize);
  let limit = box.top + Math.min(PREVIEW_LINES * line, viewportHeight * PREVIEW_VIEWPORT_SHARE);
  if (!viewportHeight || box.bottom <= limit + 0.5) return;
  // AGT-447: the details block is cut line by line like the text, not hidden whole.
  const flat = (node: HTMLElement): HTMLElement[] =>
    node.hasAttribute("data-markdown-preview") || node.hasAttribute("data-result-details")
      ? blockChildren(node).flatMap(flat)
      : [node];
  const blocks = blockChildren(content).flatMap(flat);
  for (const [index, node] of blocks.entries()) {
    const rect = node.getBoundingClientRect();
    // AGT-524: a task card expanded by the user must never be folded away or push following lines over the cut.
    if (node.hasAttribute("data-task-expanded") || node.querySelector("[data-task-expanded]")) {
      limit += Math.max(0, rect.bottom - rect.top);
      continue;
    }
    if (rect.bottom <= limit + 0.5) continue;

    const rest = blocks.slice(index + 1);
    const table = node.querySelector<HTMLTableElement>(":scope > table, :scope > div > table");
    const items = table
      ? Array.from(table.tBodies).flatMap((body) => Array.from(body.rows))
      : node.matches("ul, ol")
        ? blockChildren(node)
        : [];
    const firstHidden = items.findIndex((item) => item.getBoundingClientRect().bottom > limit);
    const priorItem = items[firstHidden - 1];
    const nextItem = items[firstHidden];
    if (priorItem && nextItem) {
      const hidden = items.slice(firstHidden);
      return {
        bottom: Math.ceil(priorItem.getBoundingClientRect().bottom - box.top),
        firstHidden: nextItem,
        hidden: [...hidden, ...rest],
      };
    }

    const paragraph = paragraphCut(node, limit);
    if (paragraph && paragraph.bottom > rect.top) {
      return {
        bottom: Math.ceil(paragraph.bottom - box.top),
        firstHidden: node,
        hidden: rest,
        paragraph: paragraph.paragraph,
      };
    }

    return {
      bottom: Math.max(0, Math.floor(rect.top - box.top)),
      firstHidden: node,
      hidden: [node, ...rest],
    };
  }
}
