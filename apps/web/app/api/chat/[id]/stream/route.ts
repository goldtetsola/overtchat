import { auth } from "@/lib/auth/server";
import { getActiveStreamId, getChat, getMessages } from "@/lib/db/chats";
import { failChatStream, getChatGeneration } from "@/lib/db/chatTurns";
import { listModelConfigs } from "@/lib/db/modelConfigs";
import { controlResearchRequest } from "@/lib/chat/research-config";
import { parseChatRequest } from "@/lib/chat/request";
import { chatErrorResponse, runChat } from "@/lib/chat/run";
import * as cancelRegistry from "@/lib/streams/cancel-registry";
import { resumeChatStreamResponse } from "@/lib/streams/http";

export const maxDuration = 300;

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

  const streamId = await getActiveStreamId(id);
  if (!streamId) return new Response(null, { status: 204 });

  const generation = await getChatGeneration(streamId, session.user.id);
  if (generation?.research && !cancelRegistry.has(streamId)) {
    try {
      const job = generation.research.mode === "resume" ? {id: generation.research.jobId}
        : await controlResearchRequest({userId: session.user.id, chatId: id, requestId: generation.clientRequestId});
      const modelConfigId = chat.modelConfigId ?? (await listModelConfigs()).find((model) => model.enabled && model.modelType !== "image")?.id;
      if (!modelConfigId) return new Response("Choose a chat model to recover research.", {status: 503});
      const parsed = await parseChatRequest(new Request(req.url, {method: "POST", body: JSON.stringify({
        messages: await getMessages(id), chatId: id, modelConfigId, clientRequestId: generation.clientRequestId,
        temporary: false, webSearchEnabled: false,
      })}));
      // The private worker survives this server's restart. Reattach its report
      // producer to the same canonical generation instead of replaying a dead
      // Redis producer or starting a second research job.
      return await runChat(req, session.user, parsed, {researchRecovery: {streamId, ...(job?.id ? {jobId: job.id} : {})}});
    } catch (error) {
      return chatErrorResponse(error);
    }
  }

  let response: Response | null;
  try {
    response = await resumeChatStreamResponse(streamId);
  } catch (error) {
    console.warn("[resumable-stream] failed to resume stream", error);
    if (!cancelRegistry.has(streamId)) {
      failChatStream({
        chatId: id,
        streamId,
        error: "Generation stream could not be resumed.",
      });
    }
    return new Response(null, { status: 204 });
  }
  if (!response) {
    if (!cancelRegistry.has(streamId)) {
      failChatStream({
        chatId: id,
        streamId,
        error: "Generation stream was no longer available.",
      });
    }
    return new Response(null, { status: 204 });
  }
  return response;
}
