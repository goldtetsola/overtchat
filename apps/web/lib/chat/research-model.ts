import type { LanguageModelV4, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import type { UIMessage } from "ai";

export const RESEARCH_ROUTES = {
  planner: "devin/claude-fable-5-2",
  researcher: "devin/gemini-4-neon",
  verifier: "devin/gpt-6-2-astra",
  writer: "devin/gpt-6-2-sol",
} as const;

export function researchCommand(text: string): string | null {
  const match = /^\/research(?:\s+([\s\S]*))?$/i.exec(text.trim());
  return match ? (match[1] ?? "").trim() : null;
}

// The worker frames its research question from this transcript, so a
// follow-up such as "go deeper" keeps the subject it refers to.
export function researchConversation(messages: readonly UIMessage[], limit = 40_000): string {
  return messages.flatMap((message) => {
    const text = message.parts.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n").trim();
    return text && message.role !== "system" ? [`${message.role === "user" ? "User" : "Assistant"}: ${text}`] : [];
  }).join("\n\n").slice(-limit);
}

export type ResearchConnection = {
  model: string;
  baseUrl: string;
  apiKey: string | null;
  headers: Record<string, string>;
};
export type ResearchJob = { id: string; status: string; stage: string; report?: string; error?: string };
type ResearchOptions = {
  url: string;
  token: string;
  userId: string;
  chatId: string;
  requestId: string;
  query: string;
  conversation?: string;
  models?: Record<keyof typeof RESEARCH_ROUTES, ResearchConnection>;
  fallbacks?: Record<string, { url: string; headers: Record<string, string> }>;
  resumeJobId?: string;
  pollMs?: number;
  outageTimeoutMs?: number;
  onCancelled?: () => void;
};

// A private job is exposed through the normal AI SDK stream. The saved assistant
// response is the writer's report, without a second model transforming it.
export function researchModel(options: ResearchOptions): LanguageModelV4 {
  const scope = new URLSearchParams({ user_id: options.userId, chat_id: options.chatId });
  const requestScope = new URLSearchParams({ user_id: options.userId, chat_id: options.chatId, request_id: options.requestId });
  if (options.resumeJobId) requestScope.set("job_id", options.resumeJobId);
  const request = async (path: string, init: RequestInit = {}): Promise<ResearchJob> => {
    const response = await fetch(`${options.url.replace(/\/$/, "")}${path}`, {
      ...init,
      signal: init.signal ?? AbortSignal.timeout(30_000),
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${options.token}` },
    });
    if (!response.ok) {
      // Worker logs contain diagnostics; never echo private transport responses.
      throw Object.assign(new Error(`Research worker request failed (${response.status}).`), {status: response.status});
    }
    return response.json() as Promise<ResearchJob>;
  };
  return {
    specificationVersion: "v4",
    provider: "gpt-researcher",
    modelId: options.models?.writer.model ?? RESEARCH_ROUTES.writer,
    supportedUrls: {},
    doGenerate: async () => { throw new Error("Research requires streaming."); },
    doStream: async ({ abortSignal }) => ({
      stream: new ReadableStream<LanguageModelV4StreamPart>({
        async start(controller) {
          let job: ResearchJob | undefined;
          const cancel = async () => {
            await request(`/requests?${requestScope}`, { method: "DELETE" });
          };
          const onAbort = () => { void cancel().catch(() => undefined); };
          const wait = () => new Promise<void>((resolve) => {
            const done = () => { clearTimeout(timer); abortSignal?.removeEventListener("abort", done); resolve(); };
            const timer = setTimeout(done, options.pollMs ?? 2000);
            abortSignal?.addEventListener("abort", done, {once: true});
          });
          const waiting = () => controller.enqueue({type: "reasoning-delta", id: "research-progress", delta: "Waiting for the research worker to reconnect…\n"});
          let outageStartedAt: number | undefined;
          const outage = () => {
            outageStartedAt ??= Date.now();
            if (Date.now() - outageStartedAt >= (options.outageTimeoutMs ?? 120_000)) {
              throw new Error("Research connection lost. The job may still be running. Use /research resume to recover it, or retry Stop when the worker is reachable.");
            }
            waiting();
          };
          const finish = () => controller.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: {
            inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
            outputTokens: { total: undefined, text: undefined, reasoning: undefined },
          } });
          const terminal = (error: unknown) => typeof error === "object" && error !== null && "status" in error &&
            typeof error.status === "number" && error.status >= 400 && error.status < 500;
          abortSignal?.addEventListener("abort", onAbort, { once: true });
          try {
            abortSignal?.throwIfAborted();
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "reasoning-start", id: "research-progress" });
            while (!job) {
              abortSignal?.throwIfAborted();
              try {
                job = await request("/jobs", { method: "POST", body: JSON.stringify({
                  userId: options.userId, chatId: options.chatId, requestId: options.requestId,
                  query: options.query, conversation: options.conversation ?? "", models: options.models ?? {}, fallbacks: options.fallbacks ?? {}, jobId: options.resumeJobId,
                }) });
              } catch (error) {
                if (terminal(error)) throw error;
                // An acknowledgment can be lost after admission. Repeating
                // this request key joins the same job and never reruns it.
                outage();
                await wait();
              }
            }
            outageStartedAt = undefined;
            let previous = "";
            let heartbeat = 0;
            while (job.status === "running") {
              if (abortSignal?.aborted) { await cancel(); throw abortSignal.reason; }
              if (previous !== job.stage || ++heartbeat % 10 === 0) {
                controller.enqueue({ type: "reasoning-delta", id: "research-progress", delta: `${job.stage}\n` });
                previous = job.stage;
              }
              await wait();
              if (abortSignal?.aborted) { await cancel(); throw abortSignal.reason; }
              try {
                job = await request(`/jobs/${encodeURIComponent(job.id)}?${scope}`);
                outageStartedAt = undefined;
              } catch (error) {
                if (terminal(error)) throw error;
                // Keep the native generation active during an outage, so
                // Stop can report a failed cancellation and be retried.
                outage();
              }
            }
            if (abortSignal?.aborted) { await cancel(); throw abortSignal.reason; }
            if (job.status === "cancelled") {
              options.onCancelled?.();
              controller.enqueue({type: "reasoning-end", id: "research-progress"});
              finish();
              return;
            }
            if (job.status !== "complete" || !job.report?.trim()) {
              throw new Error(job.error || `Research ${job.status}. Start a new /research request to retry.`);
            }
            controller.enqueue({ type: "reasoning-end", id: "research-progress" });
            controller.enqueue({ type: "text-start", id: "research-report" });
            controller.enqueue({ type: "text-delta", id: "research-report", delta: job.report });
            controller.enqueue({ type: "text-end", id: "research-report" });
            // Multi-model usage is recorded per call by the worker, rather than
            // mispriced as if every token came from the selected chat model.
            finish();
          } catch (error) {
            // A timed-out POST may already have started work. The caller-known
            // key cancels it even when its job ID never reached this process.
            if ((!job && options.query.toLowerCase() !== "resume") || abortSignal?.aborted) await cancel().catch(() => undefined);
            controller.enqueue({ type: "error", error });
          } finally {
            abortSignal?.removeEventListener("abort", onAbort);
            controller.close();
          }
        },
      }),
    }),
  };
}
