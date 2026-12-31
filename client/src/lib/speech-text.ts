import { fromMarkdown } from "mdast-util-from-markdown";
import type { Nodes } from "mdast";

// Render visible wording only. Markdown destinations may contain balanced
// parentheses, titles or references, and labels can contain formatting.
function wording(node: Nodes): string {
  switch (node.type) {
    case "definition":
    case "html": return "";
    case "image":
    case "imageReference": return node.alt ?? "";
    case "thematicBreak":
    case "break": return "\n";
  }
  if ("value" in node) return node.value;
  if (!("children" in node)) return "";
  const inline = ["paragraph", "heading", "link", "linkReference", "strong", "emphasis"].includes(node.type);
  return node.children.map(wording).join(inline ? "" : "\n");
}

export function speechText(text: string): string {
  if (!/\]\(|\]\[|:\/\/|www\.|github\.com\//i.test(text)) return text;
  // Autolinks and code spans can still have a URL as their visible text.
  const spoken = wording(fromMarkdown(text))
    .replace(/\b(?:[a-z][\w+.-]*:\/\/|www\.|github\.com\/)[^\s<>"`]+/gi, (url, index, source) => {
      const punctuation = url.match(/[.,!?;:]+$/)?.[0] ?? "";
      const wrapper = source[index - 1];
      return (wrapper === "(" ? ")" : wrapper === "[" ? "]" : "") + punctuation;
    })
    .replace(/\(\s*\)|\[\s*\]/g, "")
    .replace(/[ \t]+([.,!?;:])/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  return /[\p{L}\p{N}]/u.test(spoken) ? spoken : "Link in chat.";
}
