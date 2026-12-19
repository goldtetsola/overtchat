import {afterEach, expect, it, vi} from "vitest";
const mocks = vi.hoisted(() => ({models: vi.fn(), servers: vi.fn(), headers: vi.fn()}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/db/modelConfigs", () => ({listModelConfigs: mocks.models, modelConfigForUser: (row: unknown) => row}));
vi.mock("@/lib/db/mcpServers", () => ({listChatMcpServers: mocks.servers}));
vi.mock("@/lib/mcp/client", () => ({httpHeaders: mocks.headers}));
import {configuredResearchModel} from "./research-config";
import {RESEARCH_ROUTES} from "./research-model";
const input = {userId: "alice", chatId: "chat", requestId: "request", query: "resume"};
afterEach(() => {vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.resetAllMocks();});
function environment() {vi.stubEnv("DEEP_RESEARCH_URL", "http://worker"); vi.stubEnv("DEEP_RESEARCH_TOKEN", "private");}

it("attaches to the exact report without current model or MCP credentials", async () => {
  environment();
  mocks.models.mockRejectedValue(new Error("Models removed"));
  mocks.servers.mockRejectedValue(new Error("MCP credentials removed"));
  const fetcher = vi.fn().mockImplementation(async () => Response.json({id: "exact-job", status: "complete", report: "Saved report"}));
  vi.stubGlobal("fetch", fetcher);
  const execution = await configuredResearchModel({...input, resumeJobId: "exact-job"});
  expect(execution.binding).toEqual({mode: "resume", jobId: "exact-job"});
  const result = await execution.model.doStream({prompt: []});
  const reader = result.stream.getReader();
  while (!(await reader.read()).done) { /* consume */ }
  expect(fetcher.mock.calls[0][0]).toContain("/jobs/exact-job?");
  expect(JSON.parse(fetcher.mock.calls[1][1].body)).toMatchObject({jobId: "exact-job", models: {}, fallbacks: {}});
  expect(mocks.models).not.toHaveBeenCalled();
  expect(mocks.servers).not.toHaveBeenCalled();
});

it("keeps an unavailable optional fallback from blocking SearXNG", async () => {
  environment();
  mocks.models.mockResolvedValue(Array.from(new Set(Object.values(RESEARCH_ROUTES))).map((model, index) => ({id: `model-${index}`, model, enabled: true, apiFormat: "openai-chat", baseUrl: "http://proxy/v1", headers: {}, apiKey: "secret"})));
  mocks.servers.mockResolvedValue([{name: "Firecrawl", config: {transport: "http", url: "http://mcp", headers: {}}}]);
  mocks.headers.mockImplementation(() => {throw new Error("Missing optional credential");});
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const execution = await configuredResearchModel({...input, query: "Question"});
  expect(execution.binding).toEqual({mode: "new"});
  warn.mockRestore();
});

it("accepts explicit config ID overrides including Google Gemini fallback models", async () => {
  environment();
  vi.stubEnv("DEEP_RESEARCH_PLANNER_CONFIG_ID", " api-neon ");
  vi.stubEnv("DEEP_RESEARCH_RESEARCHER_CONFIG_ID", "api-helium");
  vi.stubEnv("DEEP_RESEARCH_VERIFIER_CONFIG_ID", "api-carbon");
  vi.stubEnv("DEEP_RESEARCH_WRITER_CONFIG_ID", "api-neon");
  mocks.models.mockResolvedValue([
    {id: "api-neon", model: "gemini-4-neon", providerId: "google", apiFormat: "auto", enabled: true, baseUrl: "https://generativelanguage.googleapis.com/v1beta", apiKey: " key ", headers: null},
    {id: "api-carbon", model: "gemini-4-carbon", providerId: "google", apiFormat: "auto", enabled: true, baseUrl: "https://generativelanguage.googleapis.com/v1beta/", apiKey: "key", headers: null},
    {id: "api-helium", model: "gemini-4-helium", providerId: "google", apiFormat: "auto", enabled: true, baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/", apiKey: "key", headers: null},
  ]);
  mocks.servers.mockResolvedValue([]);
  const fetcher = vi.fn().mockImplementation(async () => Response.json({id: "job-1", status: "complete", report: "Done"}));
  vi.stubGlobal("fetch", fetcher);
  const execution = await configuredResearchModel({...input, query: "Question"});
  const result = await execution.model.doStream({prompt: []});
  const reader = result.stream.getReader();
  while (!(await reader.read()).done) { /* consume */ }
  const sent = JSON.parse(fetcher.mock.calls[0][1].body);
  expect(sent.models.planner).toMatchObject({model: "gemini-4-neon", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", apiKey: "key"});
  expect(sent.models.verifier).toMatchObject({model: "gemini-4-carbon", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai"});
  expect(sent.models.researcher).toMatchObject({model: "gemini-4-helium", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai"});
  expect(sent.models.writer).toMatchObject({model: "gemini-4-neon", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai"});
});

it("prefers enabled gemini-helium for the default researcher role and ignores disabled rows", async () => {
  environment();
  vi.stubEnv("DEEP_RESEARCH_PLANNER_CONFIG_ID", "   ");
  mocks.models.mockResolvedValue([
    {id: "old-neon", model: "gemini-neon", enabled: false, apiFormat: "openai-chat", baseUrl: "http://old/v1", headers: {}, apiKey: "old"},
    {id: "neon", model: "gemini-neon", enabled: true, apiFormat: "openai-chat", baseUrl: "http://proxy/v1", headers: {}, apiKey: "secret"},
    {id: "carbon", model: "gemini-carbon", enabled: true, apiFormat: "openai-chat", baseUrl: "http://proxy/v1", headers: {}, apiKey: "secret"},
    {id: "hydrogen", model: "gemini-hydrogen", enabled: true, apiFormat: "openai-chat", baseUrl: "http://proxy/v1", headers: {}, apiKey: "secret"},
    {id: "helium", model: "gemini-helium", enabled: true, apiFormat: "openai-chat", baseUrl: "http://proxy/v1", headers: {}, apiKey: "secret"},
  ]);
  mocks.servers.mockResolvedValue([]);
  const fetcher = vi.fn().mockImplementation(async () => Response.json({id: "job-2", status: "complete", report: "Done"}));
  vi.stubGlobal("fetch", fetcher);
  const execution = await configuredResearchModel({...input, query: "Question"});
  const result = await execution.model.doStream({prompt: []});
  const reader = result.stream.getReader();
  while (!(await reader.read()).done) { /* consume */ }
  const sent = JSON.parse(fetcher.mock.calls[0][1].body);
  expect(sent.models.researcher.model).toBe("gemini-helium");
});

it("rejects disabled, image, missing, or unsupported-format config overrides without leaking env values", async () => {
  environment();
  vi.stubEnv("DEEP_RESEARCH_PLANNER_CONFIG_ID", "secret-missing-id");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  mocks.models.mockResolvedValue([]);
  await expect(configuredResearchModel({...input, query: "Question"})).rejects.toThrow(/^Configure one enabled Deep Research planner model\.$/);
  warn.mockRestore();

  vi.stubEnv("DEEP_RESEARCH_PLANNER_CONFIG_ID", "bad");
  mocks.models.mockResolvedValue([{id: "bad", model: "claude-sonnet", providerId: "anthropic", apiFormat: "anthropic-messages", enabled: true, baseUrl: "https://api.anthropic.com/v1", apiKey: "k"}]);
  await expect(configuredResearchModel({...input, query: "Question"})).rejects.toThrow("planner needs an enabled Chat Completions or Google Gemini connection");

  mocks.models.mockResolvedValue([{id: "bad", model: "gemini-4-neon", modelType: "image", providerId: "google", apiFormat: "auto", enabled: true, baseUrl: "https://generativelanguage.googleapis.com/v1beta", apiKey: "k"}]);
  await expect(configuredResearchModel({...input, query: "Question"})).rejects.toThrow("planner needs an enabled Chat Completions or Google Gemini connection");

  mocks.models.mockResolvedValue([{id: "bad", model: "gemini-4-neon", providerId: "google", apiFormat: "auto", enabled: true, baseUrl: "https://generativelanguage.googleapis.com/v1beta", apiKey: "   "}]);
  await expect(configuredResearchModel({...input, query: "Question"})).rejects.toThrow("planner needs an enabled Chat Completions or Google Gemini connection");

  mocks.models.mockResolvedValue([{id: "bad", model: "gemini-4-neon", providerId: "google", apiFormat: "auto", enabled: true, baseUrl: "https://generativelanguage.googleapis.com/v1beta?foo=bar", apiKey: "k"}]);
  await expect(configuredResearchModel({...input, query: "Question"})).rejects.toThrow("planner needs an enabled Chat Completions or Google Gemini connection");

  mocks.models.mockResolvedValue([{id: "bad", model: "gemini-4-neon", providerId: "google", apiFormat: "auto", enabled: false, baseUrl: "https://generativelanguage.googleapis.com/v1beta", apiKey: "k"}]);
  await expect(configuredResearchModel({...input, query: "Question"})).rejects.toThrow("planner needs an enabled Chat Completions or Google Gemini connection");
});
