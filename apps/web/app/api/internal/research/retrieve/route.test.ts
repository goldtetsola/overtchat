import { afterEach, expect, it, vi } from "vitest";
vi.mock("@yoloyash/web-basics", () => ({
  createSearxngSearchProvider: vi.fn(() => ({id: "searxng"})),
  webSearch: vi.fn(async () => ({provider: "searxng", sources: [{url: "https://example.org"}]})),
  fetchUrl: vi.fn(async () => { throw new Error("Blocked private address"); }),
}));
import { POST } from "./route";
import { fetchUrl, webSearch } from "@yoloyash/web-basics";

afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });
const call = (body: unknown, token = "private") => POST(new Request("http://app/api/internal/research/retrieve", {
  method: "POST", headers: {Authorization: `Bearer ${token}`, "Content-Type": "application/json"}, body: JSON.stringify(body),
}));

it("requires the private service secret before retrieving anything", async () => {
  vi.stubEnv("DEEP_RESEARCH_TOKEN", "private");
  expect((await call({kind: "search", query: "question", limit: 3}, "wrong")).status).toBe(401);
  expect(webSearch).not.toHaveBeenCalled();
});

it("uses only SearXNG for discovery and rejects unknown request fields", async () => {
  vi.stubEnv("DEEP_RESEARCH_TOKEN", "private");
  expect((await call({kind: "search", query: "question", limit: 3})).status).toBe(200);
  expect(webSearch).toHaveBeenCalledWith(expect.objectContaining({query: "question"}), {id: "searxng"});
  expect((await call({kind: "search", query: "question", limit: 3, apiKey: "injected"})).status).toBe(400);
});

it("keeps Web Basics as the URL security boundary without returning internal errors", async () => {
  vi.stubEnv("DEEP_RESEARCH_TOKEN", "private");
  vi.mocked(fetchUrl).mockRejectedValueOnce(Object.assign(new Error("Private address"), {name: "ValidationError"}));
  const response = await call({kind: "fetch", url: "http://127.0.0.1/private"});
  expect(fetchUrl).toHaveBeenCalled();
  expect(response.status).toBe(403);
  expect(await response.text()).toBe("Source rejected by retrieval policy");
});
