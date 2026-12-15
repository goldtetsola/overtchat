import {afterEach, expect, it, vi} from "vitest";
const mocks = vi.hoisted(() => ({models: vi.fn(), servers: vi.fn(), headers: vi.fn()}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/db/modelConfigs", () => ({listModelConfigs: mocks.models, modelConfigForUser: (row: unknown) => row}));
vi.mock("@/lib/db/mcpServers", () => ({listEffectiveMcpServers: mocks.servers}));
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

it("rejects config overrides that substitute a different role model", async () => {
  environment();
  vi.stubEnv("DEEP_RESEARCH_PLANNER_CONFIG_ID", "wrong");
  mocks.models.mockResolvedValue([{id: "wrong", model: RESEARCH_ROUTES.verifier, enabled: true, apiFormat: "openai-chat", baseUrl: "http://proxy/v1"}]);
  await expect(configuredResearchModel({...input, query: "Question"})).rejects.toThrow("planner needs an enabled Chat Completions connection");
});
