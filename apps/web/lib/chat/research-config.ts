import "server-only";
import { listModelConfigs, modelConfigForUser } from "@/lib/db/modelConfigs";
import { listEffectiveMcpServers } from "@/lib/db/mcpServers";
import { httpHeaders } from "@/lib/mcp/client";
import { ChatRequestError } from "@/lib/chat/request";
import { connectionHeaders } from "@/lib/providers/server/request-headers";
import { RESEARCH_ROUTES, researchModel, type ResearchConnection, type ResearchJob } from "./research-model";

export async function controlResearchRequest(input: { userId: string; chatId: string; requestId: string; jobId?: string }, cancel = false): Promise<ResearchJob | null> {
  const url = process.env.DEEP_RESEARCH_URL;
  const token = process.env.DEEP_RESEARCH_TOKEN;
  if (!url || !token) return null;
  const scope = new URLSearchParams({user_id: input.userId, chat_id: input.chatId, request_id: input.requestId});
  if (input.jobId) scope.set("job_id", input.jobId);
  const response = await fetch(`${url.replace(/\/$/, "")}/requests?${scope}`, {
    method: cancel ? "DELETE" : "GET", headers: {Authorization: `Bearer ${token}`}, signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new ChatRequestError("The research worker could not be reached. Try again.", 503);
  return response.json() as Promise<ResearchJob>;
}

export async function configuredResearchModel(input: {
  userId: string; role?: string; chatId: string; requestId: string; query: string; conversation?: string; resumeJobId?: string;
}) {
  const url = process.env.DEEP_RESEARCH_URL;
  const token = process.env.DEEP_RESEARCH_TOKEN;
  if (!url || !token) throw new ChatRequestError("Deep Research is not configured on this server.", 503);
  if (!input.query) throw new ChatRequestError("Use /research followed by your question.");
  const state = {cancelled: false};
  const onCancelled = () => {state.cancelled = true;};
  if (input.query.toLowerCase() === "resume") {
    const scope = new URLSearchParams({user_id: input.userId, chat_id: input.chatId});
    const response = await fetch(`${url.replace(/\/$/, "")}/jobs/${input.resumeJobId ? encodeURIComponent(input.resumeJobId) : "latest"}?${scope}`, {
      headers: {Authorization: `Bearer ${token}`}, signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new ChatRequestError("No recoverable research job was found in this chat.", response.status === 404 ? 404 : 503);
    const job = await response.json() as ResearchJob;
    return {model: researchModel({...input, resumeJobId: job.id, url, token, onCancelled}), binding: {mode: "resume" as const, jobId: job.id}, state};
  }
  const configs = await listModelConfigs();
  const models = {} as Record<keyof typeof RESEARCH_ROUTES, ResearchConnection>;
  for (const [role, route] of Object.entries(RESEARCH_ROUTES)) {
    const configuredId = process.env[`DEEP_RESEARCH_${role.toUpperCase()}_CONFIG_ID`];
    const matches = configs.filter((row) => configuredId ? row.id === configuredId : row.model === route);
    if (matches.length !== 1) throw new ChatRequestError(`Configure one enabled Deep Research ${role} model (${route}).`, 503);
    const config = modelConfigForUser(matches[0], input.userId);
    if (config.model !== route || !config.enabled || config.modelType === "image" || config.apiFormat !== "openai-chat" || !config.baseUrl) {
      throw new ChatRequestError(`Deep Research ${role} needs an enabled Chat Completions connection.`, 503);
    }
    models[role as keyof typeof RESEARCH_ROUTES] = {
      model: config.model, baseUrl: config.baseUrl, apiKey: config.apiKey, headers: connectionHeaders({...config, chatId: input.chatId}) ?? {},
    };
  }
  const fallbacks: Record<string, {url: string; headers: Record<string, string>}> = {};
  for (const server of await listEffectiveMcpServers(input.userId, input.role)) {
    const name = server.name.toLowerCase();
    const provider = name === "firecrawl" ? "firecrawl" : name === "exa" ? "exa" : null;
    if (provider && server.config.transport === "http") {
      try {
        fallbacks[provider] = { url: server.config.url, headers: httpHeaders(server.config) };
      } catch {
        console.warn(`[deep-research] Optional ${provider} connection is unavailable; using primary retrieval.`);
      }
    }
  }
  return {model: researchModel({ ...input, models, fallbacks, url, token, onCancelled }), binding: {mode: "new" as const}, state};
}
