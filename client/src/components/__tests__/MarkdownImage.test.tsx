import test from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import { MarkdownImage } from "../MarkdownImage.tsx";

test("chat Markdown preserves artifact and remote images while sanitizing unsafe protocols", () => {
  const html = renderToStaticMarkup(<ReactMarkdown components={{ img: MarkdownImage }}>{
    '![capture](/api/browser/artifacts/pane/session/id.png)\n\n![remote](https://example.com/image.png)\n\n![unsafe](file:///etc/passwd)\n\n![script](javascript:alert)'
  }</ReactMarkdown>);
  assert.match(html, /src="\/api\/browser\/artifacts\/pane\/session\/id.png"/);
  assert.match(html, /src="https:\/\/example.com\/image.png"/);
  assert.doesNotMatch(html, /src="(?:file:|javascript:)/);
  assert.match(html, /unsafe \(image unavailable\)/);
});

test("browser completion directive examples remain readable in prose and code", () => {
  const directive = '::browser-complete{title="Verified page"}';
  const html = renderToStaticMarkup(<ReactMarkdown>{
    `Example: ${directive}\n\n\`${directive}\`\n\n\`\`\`text\n${directive}\n\`\`\``
  }</ReactMarkdown>);
  assert.equal(html.split("::browser-complete").length - 1, 3);
  assert.match(html, /<pre><code class="language-text">/);
});
