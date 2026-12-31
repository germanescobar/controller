import { fromMarkdown } from "mdast-util-from-markdown";
import type { Nodes } from "mdast";

// Require a path, query or fragment on unprefixed domains to spare filenames.
// Consume balanced parentheses in paths, leaving surrounding wrappers in prose.
const rawUrl = /\b(?:[a-z][\w+.-]*:\/\/|www\.|(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?(?=[/?#]))(?:[^\s<>"`()\]]|\([^\s()]*\))+/gi;

// Remove URLs before joining Markdown nodes so prose following an autolink
// cannot become part of its path, even without an intervening space.
function omitUrls(value: string) {
  return value.replace(rawUrl, url => url.match(/[.,!?;:]+$/)?.[0] ?? "");
}

// Render visible wording only. Markdown destinations may contain balanced
// parentheses, titles or references, and labels can contain formatting.
function wording(node: Nodes): string {
  switch (node.type) {
    case "definition":
    case "html": return "";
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
  if (!/\]\(|\]\[/.test(text) && text.search(rawUrl) < 0) return text;
  const spoken = wording(fromMarkdown(text))
    .replace(/\(\s*\)|\[\s*\]/g, "")
    .replace(/[ \t]+([.,!?;:]|[—–](?=\S))/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  return /[\p{L}\p{N}]/u.test(spoken) ? spoken : "Link in chat.";
}
