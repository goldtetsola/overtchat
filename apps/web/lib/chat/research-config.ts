import "server-only";
import { listModelConfigs, modelConfigForUser } from "@/lib/db/modelConfigs";
import { listChatMcpServers } from "@/lib/db/mcpServers";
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

type ResearchRole = keyof typeof RESEARCH_ROUTES;

const RESEARCH_ROLE_CANDIDATES: Record<ResearchRole, readonly string[]> = {
  planner: [RESEARCH_ROUTES.planner],
  researcher: ["gemini-helium", RESEARCH_ROUTES.researcher],
  verifier: [RESEARCH_ROUTES.verifier],
  writer: [RESEARCH_ROUTES.writer],
};

function researchBaseUrl(config: {
  providerId?: string;
  apiFormat: string;
  baseUrl: string;
  apiKey?: string | null;
}): string | null {
  const baseUrl = config.baseUrl?.trim();
  if (!baseUrl) return null;
  if (config.apiFormat === "openai-chat") return baseUrl;
  if (config.providerId === "google" && config.apiFormat === "auto") {
    if (!config.apiKey?.trim()) return null;
    try {
      const parsed = new URL(baseUrl);
      if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.search || parsed.hash) {
        return null;
      }
      const pathname = parsed.pathname.replace(/\/+$/, "");
      parsed.pathname = pathname.toLowerCase().endsWith("/openai") ? pathname : `${pathname}/openai`;
      return parsed.toString();
    } catch {
      return null;
    }
  }
  return null;
}

function selectRoleConfig<
  T extends { id: string; model: string; enabled: boolean; modelType?: string },
>(configs: readonly T[], role: ResearchRole, configuredId: string | undefined): T {
  if (configuredId) {
    const matches = configs.filter((row) => row.id === configuredId);
    if (matches.length !== 1) {
      console.warn(`[deep-research] DEEP_RESEARCH_${role.toUpperCase()}_CONFIG_ID did not match a configured model.`);
      throw new ChatRequestError(`Configure one enabled Deep Research ${role} model.`, 503);
    }
    return matches[0];
  }
  for (const candidate of RESEARCH_ROLE_CANDIDATES[role]) {
    const matches = configs.filter(
      (row) => row.enabled && row.modelType !== "image" && row.model === candidate,
    );
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new ChatRequestError(`Configure one enabled Deep Research ${role} model (${candidate}).`, 503);
    }
  }
  throw new ChatRequestError(`Configure one enabled Deep Research ${role} model (${RESEARCH_ROLE_CANDIDATES[role].join(" or ")}).`, 503);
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
  const models = {} as Record<ResearchRole, ResearchConnection>;
  for (const role of Object.keys(RESEARCH_ROUTES) as ResearchRole[]) {
    const configuredId = process.env[`DEEP_RESEARCH_${role.toUpperCase()}_CONFIG_ID`]?.trim() || undefined;
    const selected = selectRoleConfig(configs, role, configuredId);
    const config = modelConfigForUser(selected, input.userId);
    const baseUrl = researchBaseUrl(config);
    if (!config.enabled || config.modelType === "image" || !baseUrl) {
      throw new ChatRequestError(`Deep Research ${role} needs an enabled Chat Completions or Google Gemini connection.`, 503);
    }
    models[role] = {
      model: config.model,
      baseUrl,
      apiKey: config.providerId === "google" ? config.apiKey?.trim() || null : config.apiKey,
      headers: connectionHeaders({...config, chatId: input.chatId}) ?? {},
    };
  }
  const fallbacks: Record<string, {url: string; headers: Record<string, string>}> = {};
  for (const server of await listChatMcpServers(input.userId, input.role, null)) {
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
