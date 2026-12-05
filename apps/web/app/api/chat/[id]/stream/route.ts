import { auth } from "@/lib/auth/server";
import { getChat, getMessages } from "@/lib/db/chats";
import {
  failChatStream,
  getChatGeneration,
  type ChatGenerationRow,
} from "@/lib/db/chatTurns";
import { listModelConfigs } from "@/lib/db/modelConfigs";
import { controlResearchRequest } from "@/lib/chat/research-config";
import { ChatRequestError, parseChatRequest } from "@/lib/chat/request";
import { chatErrorResponse, runChat } from "@/lib/chat/run";
import * as cancelRegistry from "@/lib/streams/cancel-registry";
import { replyStreamResponse } from "@/lib/streams/http";

export const maxDuration = 300;

/**
 * Reads a reply in progress.
 *
 * `?stream=<id>&after=<n>` reads one reply from event `n` on; a client that
 * lost its connection passes the number of the last event it received. Without
 * `stream`, the chat's running reply is read from its start, which is what
 * clients from before numbered events do.
 *
 * 204 means there are no events to read: the reply ended some minutes ago,
 * or never ran here.
 * The generation's status says which.
 */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await auth.api.getSession({ headers: req.headers });
  if (!session)
    return new Response("Unauthorized", { status: 401 });

  const { id } = await params;
  const chat = await getChat(id, session.user.id);
  if (!chat) return new Response("Not found", { status: 404 });

  const query = new URL(req.url).searchParams;
  const requested = query.get("stream");
  let after = 0;
  let generation: ChatGenerationRow | null = null;
  if (requested) {
    generation = await getChatGeneration(requested, session.user.id);
    if (!generation || generation.chatId !== id) {
      return new Response("Not found", { status: 404 });
    }
    const parsed = Number(query.get("after") ?? "0");
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      return new Response("Invalid event number", { status: 400 });
    }
    after = parsed;
  }
  const streamId = requested ?? chat.activeStreamId;
  if (!streamId) return new Response(null, { status: 204 });

  const response = replyStreamResponse(streamId, after);
  if (response) return response;

  // The chat still names this reply as running, yet nothing in this process
  // is producing it: the process that was has gone.
  if (chat.activeStreamId === streamId && !cancelRegistry.has(streamId)) {
    generation ??= await getChatGeneration(streamId, session.user.id);
    if (generation?.research) {
      return recoverResearch(req, session.user, chat, generation, after);
    }
    // Record that, or the chat would wait on it for ever.
    failChatStream({
      chatId: id,
      streamId,
      error: "Generation stream was no longer available.",
    });
  }
  return new Response(null, { status: 204 });
}

/**
 * The research worker outlives this server. Its job is reattached to the same
 * generation instead of the reply failing or a second job starting. The new
 * run is numbered above the old one's events, so a reader that kept the old
 * run reads all of it, like a reloaded one.
 */
async function recoverResearch(
  req: Request,
  user: Parameters<typeof runChat>[1],
  chat: { id: string; modelConfigId: string | null },
  generation: ChatGenerationRow,
  after: number,
): Promise<Response> {
  const research = generation.research!;
  try {
    const job = research.mode === "resume"
      ? { id: research.jobId }
      : await controlResearchRequest({ userId: user.id, chatId: chat.id, requestId: generation.clientRequestId });
    const modelConfigId = chat.modelConfigId ??
      (await listModelConfigs()).find((model) => model.enabled && model.modelType !== "image")?.id;
    if (!modelConfigId) return new Response("Choose a chat model to recover research.", { status: 503 });
    const parsed = await parseChatRequest(new Request(req.url, {
      method: "POST",
      body: JSON.stringify({
        messages: await getMessages(chat.id), chatId: chat.id, modelConfigId,
        clientRequestId: generation.clientRequestId, temporary: false, webSearchEnabled: false,
      }),
    }));
    // A receipt, not a body read from event 0: the reply is read from `after` below.
    const headers = new Headers(req.headers);
    headers.set("Accept", "application/json");
    const started = await runChat(new Request(req.url, { headers }), user, parsed, {
      researchRecovery: { streamId: generation.id, ...(job?.id ? { jobId: job.id } : {}) },
    });
    if (!started.ok) return started;
  } catch (error) {
    if (error instanceof ChatRequestError && error.status === 404) {
      // The worker no longer has the job, so nothing can finish this reply.
      failChatStream({
        chatId: chat.id,
        streamId: generation.id,
        error: "The research job is no longer available. Start a new /research request.",
      });
      return new Response(null, { status: 204 });
    }
    return chatErrorResponse(error);
  }
  return replyStreamResponse(generation.id, after) ?? new Response(null, { status: 204 });
}
