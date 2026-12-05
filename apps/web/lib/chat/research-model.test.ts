import { afterEach, describe, expect, it, vi } from "vitest";
import { ToolLoopAgent } from "ai";
import { researchCommand, researchConversation, researchModel, RESEARCH_ROUTES } from "./research-model";

afterEach(() => vi.unstubAllGlobals());
const options = {
  url: "http://worker", token: "private", userId: "alice", chatId: "chat", requestId: "request",
  query: "A research question", fallbacks: {}, pollMs: 1,
  models: Object.fromEntries(Object.entries(RESEARCH_ROUTES).map(([role, model]) => [role, {model, baseUrl: "http://proxy/v1", apiKey: null, headers: {}}])) as Parameters<typeof researchModel>[0]["models"],
};

describe("native research delivery", () => {
  it("only activates for an explicit command", () => {
    expect(researchCommand("Please /research this")).toBeNull();
    expect(researchCommand("/research\nMy question")).toBe("My question");
    expect(researchCommand("/research")).toBe("");
  });

  it("sends the earlier conversation with a new job, newest text kept when it is long", async () => {
    const conversation = researchConversation([
      {id: "1", role: "user", parts: [{type: "text", text: "Which apps summarise books?"}]},
      {id: "2", role: "assistant", parts: [{type: "reasoning", text: "hidden"}, {type: "text", text: "Blinkist and Shortform."}]},
    ]);
    expect(conversation).toBe("User: Which apps summarise books?\n\nAssistant: Blinkist and Shortform.");
    expect(researchConversation([{id: "1", role: "user", parts: [{type: "text", text: "old new"}]}], 3)).toBe("new");
    const fetcher = vi.fn().mockResolvedValue(Response.json({id: "job", status: "complete", report: "Report"}));
    vi.stubGlobal("fetch", fetcher);
    const result = await researchModel({...options, conversation}).doStream({prompt: []});
    const reader = result.stream.getReader();
    while (!(await reader.read()).done) { /* consume */ }
    expect(JSON.parse(fetcher.mock.calls[0][1].body).conversation).toBe(conversation);
  });

  it("passes the writer report unchanged through the real AI SDK UI stream", async () => {
    const report = "A readable report.\n\n[Source](https://example.org/source)";
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json({id: "job", status: "running", stage: "Searching"}))
      .mockResolvedValueOnce(Response.json({id: "job", status: "complete", stage: "Ready", report}));
    vi.stubGlobal("fetch", fetcher);
    const result = await new ToolLoopAgent({model: researchModel(options)}).stream({prompt: options.query});
    const chunks = [];
    for await (const chunk of result.toUIMessageStream({sendReasoning: true})) chunks.push(chunk);
    expect(chunks.filter((c) => c.type === "text-delta").map((c) => c.delta).join("")).toBe(report);
    expect(chunks.some((c) => c.type === "reasoning-delta")).toBe(true);
    expect(fetcher.mock.calls[1][0]).toContain("user_id=alice&chat_id=chat");
    expect(JSON.parse(fetcher.mock.calls[0][1].body).models.writer.model).toBe(RESEARCH_ROUTES.writer);
  });

  it("cancels a job even when Stop arrives before job creation returns", async () => {
    const stop = new AbortController();
    const fetcher = vi.fn().mockImplementation(async (_url, init) => {
      if (init.method === "POST") stop.abort(new Error("Stopped"));
      return Response.json({id: "job", status: "running", stage: "Searching"});
    });
    vi.stubGlobal("fetch", fetcher);
    const result = await researchModel(options).doStream({prompt: [], abortSignal: stop.signal});
    const reader = result.stream.getReader();
    while (!(await reader.read()).done) { /* consume */ }
    expect(fetcher.mock.calls.some(([url, init]) => url.includes("/requests?") && url.includes("request_id=request") && init.method === "DELETE")).toBe(true);
  });

  it("recovers an existing report without starting another inference job", async () => {
    const fetcher = vi.fn().mockResolvedValue(Response.json({id: "job", status: "complete", report: "Saved report"}));
    vi.stubGlobal("fetch", fetcher);
    const result = await researchModel({...options, query: "resume"}).doStream({prompt: []});
    const reader = result.stream.getReader();
    while (!(await reader.read()).done) { /* consume */ }
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0][0]).toBe("http://worker/jobs");
    expect(JSON.parse(fetcher.mock.calls[0][1].body).query).toBe("resume");
  });

  it("joins the same request if the job POST response is lost", async () => {
    const fetcher = vi.fn().mockRejectedValueOnce(new Error("Connection closed"))
      .mockResolvedValueOnce(Response.json({id: "job", status: "complete", report: "Recovered report"}));
    vi.stubGlobal("fetch", fetcher);
    const result = await researchModel(options).doStream({prompt: []});
    const reader = result.stream.getReader();
    while (!(await reader.read()).done) { /* consume */ }
    expect(fetcher.mock.calls[1][1].method).toBe("POST");
    expect(JSON.parse(fetcher.mock.calls[1][1].body).requestId).toBe("request");
    expect(fetcher.mock.calls[1][1].body).toBe(fetcher.mock.calls[0][1].body);
  });

  it("keeps polling the same job through a temporary outage", async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({id: "job", status: "running", stage: "Reading"}))
      .mockRejectedValueOnce(new Error("Worker offline"))
      .mockResolvedValueOnce(Response.json({id: "job", status: "complete", report: "Recovered report"}));
    vi.stubGlobal("fetch", fetcher);
    const result = await researchModel(options).doStream({prompt: []});
    const parts = [];
    const reader = result.stream.getReader();
    for (let item = await reader.read(); !item.done; item = await reader.read()) parts.push(item.value);
    expect(parts.some((part) => part.type === "error")).toBe(false);
    expect(parts.find((part) => part.type === "text-delta")).toMatchObject({delta: "Recovered report"});
    expect(fetcher.mock.calls[1][0]).toBe(fetcher.mock.calls[2][0]);
  });

  it("surfaces failure instead of producing an empty successful report", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({id: "job", status: "error", error: "No readable sources"})));
    const result = await researchModel(options).doStream({prompt: []});
    const parts = [];
    const reader = result.stream.getReader();
    for (let item = await reader.read(); !item.done; item = await reader.read()) parts.push(item.value);
    expect(parts.find((part) => part.type === "error")).toMatchObject({error: new Error("No readable sources")});
    expect(parts.some((part) => part.type === "finish")).toBe(false);
  });

  it("bounds a persistent worker outage rather than locking the chat forever", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Worker offline")));
    const result = await researchModel({...options, outageTimeoutMs: 1}).doStream({prompt: []});
    const parts = [];
    const reader = result.stream.getReader();
    for (let item = await reader.read(); !item.done; item = await reader.read()) parts.push(item.value);
    expect(parts.find((part) => part.type === "error")).toMatchObject({error: expect.objectContaining({message: expect.stringContaining("job may still be running")})});
  });

  it("settles worker cancellation without reporting a failed generation", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({id: "job", status: "cancelled"})));
    const onCancelled = vi.fn();
    const result = await researchModel({...options, onCancelled}).doStream({prompt: []});
    const parts = [];
    const reader = result.stream.getReader();
    for (let item = await reader.read(); !item.done; item = await reader.read()) parts.push(item.value);
    expect(onCancelled).toHaveBeenCalledOnce();
    expect(parts.some((part) => part.type === "error")).toBe(false);
  });
});
