import { auth } from "@/lib/auth/server";
import { getActiveStreamId, getChat } from "@/lib/db/chats";
import { completeChatStream, getChatGeneration, getLatestChatGeneration } from "@/lib/db/chatTurns";
import { controlResearchRequest } from "@/lib/chat/research-config";
import * as cancelRegistry from "@/lib/streams/cancel-registry";

export async function POST(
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
  const generation = streamId ? await getChatGeneration(streamId, session.user.id) : await getLatestChatGeneration(id, session.user.id);
  if (streamId || (generation?.research && generation.status === "error")) {
    if (generation?.research) {
      try {
        const cancelled = await controlResearchRequest({userId: session.user.id, chatId: id, requestId: generation.clientRequestId,
          ...(generation.research.mode === "resume" ? {jobId: generation.research.jobId} : {})}, true);
        if (!cancelled) throw new Error("Worker unavailable");
      } catch {
        return new Response("Research could not be stopped. Try again.", {status: 503});
      }
    }
    if (streamId && !cancelRegistry.cancel(streamId)) completeChatStream({ chatId: id, streamId, status: "aborted" });
  }

  return new Response(null, { status: 204 });
}
