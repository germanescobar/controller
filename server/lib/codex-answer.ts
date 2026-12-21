import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { codexAppServerManager, CodexRequestRejectedError } from "./codex-app-server.js";
import { sessionQueueFile } from "./paths.js";
import type { QueuedMessageInput, SessionQueueTransaction } from "./session-queue.js";

type Delivery = "sending" | "steered" | "follow-up";

/* Called under the session queue lock. Only the latest pending question can
 * be answered. Its receipt must survive both a failed transcript append and
 * a restart. Keep the answer itself out of this sidecar. */
export async function deliverCodexAnswer(
  queue: SessionQueueTransaction,
  sessionId: string,
  threadId: string,
  requestId: string,
  message: string,
  followUp: () => QueuedMessageInput
): Promise<"steered" | "queued"> {
  const file = sessionQueueFile(sessionId) + ".codex-answer";
  const digest = createHash("sha256").update(message).digest("hex");
  const previous = await readDelivery(file, requestId, digest);
  if (previous === "steered") return "steered";
  if (previous === "sending") {
    throw new Error("Codex delivery is uncertain. Check the conversation before sending another message.");
  }
  if (await queue.hasSubmission(requestId)) return "queued";

  if (!previous) {
    // A timeout or disconnect after writing the RPC cannot prove rejection.
    // Leave the claim in place on ambiguous failures, including a crash.
    await saveDelivery(file, requestId, digest, "sending");
    let outcome;
    try {
      outcome = await codexAppServerManager.steerSession(threadId, message);
    } catch (error) {
      if (error instanceof CodexRequestRejectedError) await fs.unlink(file);
      throw error;
    }
    if (outcome === "steered") {
      await saveDelivery(file, requestId, digest, "steered");
      return "steered";
    }
    await saveDelivery(file, requestId, digest, "follow-up");
  }
  await queue.enqueue({ ...followUp(), submissionId: requestId });
  return "queued";
}

async function readDelivery(file: string, requestId: string, digest: string): Promise<Delivery | null> {
  let contents: string;
  try {
    contents = await fs.readFile(file, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
  const receipt: unknown = JSON.parse(contents);
  if (!receipt || typeof receipt !== "object" || !("requestId" in receipt) ||
      !("digest" in receipt) || !("delivery" in receipt) ||
      (receipt.delivery !== "sending" && receipt.delivery !== "steered" && receipt.delivery !== "follow-up")) {
    throw new Error("Invalid Codex answer receipt");
  }
  if (receipt.requestId !== requestId) return null;
  if (receipt.digest !== digest) throw new Error("A different answer was already submitted for this request");
  return receipt.delivery;
}

async function saveDelivery(file: string, requestId: string, digest: string, delivery: Delivery) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify({ requestId, digest, delivery }));
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}
