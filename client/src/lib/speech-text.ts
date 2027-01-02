import { fromMarkdown } from "mdast-util-from-markdown";
import { parseFragment, type DefaultTreeAdapterTypes } from "parse5";
import type { Nodes } from "mdast";

// Require a path, query or fragment on unprefixed domains to spare filenames.
// Consume balanced parentheses in paths, leaving surrounding wrappers in prose.
const rawUrl = /\b(?:[a-z][\w+.-]*:\/\/|www\.|(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?(?=[/?#]))(?:[^\s<>"`()\]]|\([^\s()]*\))+/gi;

// Remove URLs before joining Markdown nodes so prose following an autolink
// cannot become part of its path, even without an intervening space.
function omitUrls(value: string) {
  return value.replace(rawUrl, url => url.match(/[.,!?;:]+$/)?.[0] ?? "");
}

// Markdown can store an entire block in one HTML node. Parse it without
// mounting untrusted markup or loading any of its linked resources.
function htmlWording(html: string): string {
  const pending: (DefaultTreeAdapterTypes.ChildNode | string)[] = parseFragment(html).childNodes.reverse();
  let result = "";
  while (pending.length) {
    const node = pending.pop()!;
    if (typeof node === "string") {
      result += node;
    } else if ("value" in node) {
      result += omitUrls(node.value);
    } else if ("tagName" in node) {
      if (["script", "style", "template", "noscript", "title"].includes(node.tagName) ||
          node.attrs.some(attr => attr.name === "hidden")) continue;
      if (/^(?:br|hr|div|p|li|h[1-6]|section|article|blockquote|pre|tr|td|th)$/.test(node.tagName)) {
        result += " ";
        pending.push(" ");
      }
      for (let i = node.childNodes.length - 1; i >= 0; i--) pending.push(node.childNodes[i]);
    }
  }
  return result;
}

// Render visible wording only. Markdown destinations may contain balanced
// parentheses, titles or references, and labels can contain formatting.
function wording(node: Nodes): string {
  switch (node.type) {
    case "definition": return "";
    case "html": return htmlWording(node.value);
    case "image":
    case "imageReference": return omitUrls(node.alt ?? "");
    case "thematicBreak":
    case "break": return "\n";
  }
  if ("value" in node) return omitUrls(node.value);
  if (!("children" in node)) return "";
  const inline = ["paragraph", "heading", "link", "linkReference", "strong", "emphasis"].includes(node.type);
  return node.children.map(wording).join(inline ? "" : "\n");
}

export function speechText(text: string): string {
  if (!/\]\(|\]\[|<a\s/i.test(text) && text.search(rawUrl) < 0) return text;
  const spoken = wording(fromMarkdown(text))
    .replace(/\(\s*\)|\[\s*\]/g, "")
    .replace(/[ \t]+([.,!?;:]|[—–](?=\S))/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  return /[\p{L}\p{N}]/u.test(spoken) ? spoken : "Link in chat.";
}
