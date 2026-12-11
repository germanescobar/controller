import test from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { TaskCommentEntry } from "../TaskComments.tsx";

test("comment entries render author, time, safe Markdown and review links", () => {
  const html = renderToStaticMarkup(<TaskCommentEntry sessionTitle="Verification session" comment={{
    id: "c", sessionId: "s", createdAt: "2026-12-07T12:00:00Z",
    body: "**Verified** [review](https://example.com/pr) <script>alert(1)</script> [bad](javascript:alert(1))",
  }} />);
  assert.match(html, /Verification session/);
  assert.match(html, /dateTime="2026-12-07T12:00:00Z"/);
  assert.match(html, /<strong>Verified<\/strong>/);
  assert.match(html, /href="https:\/\/example.com\/pr"/);
  assert.doesNotMatch(html, /<script>|href="javascript:/);
});

test("only comments explicitly marked as human render User", () => {
  const comment = { id: "c", createdAt: "2026-12-07T12:00:00Z", body: "Review complete" };
  assert.match(renderToStaticMarkup(<TaskCommentEntry comment={comment} />), />Unknown author ·/);
  assert.match(renderToStaticMarkup(<TaskCommentEntry comment={{ ...comment, authorKind: "user" }} />), />User ·/);
});
