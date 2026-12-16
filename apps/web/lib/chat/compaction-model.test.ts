import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import type { LanguageModelV4 } from "@ai-sdk/provider";
import { generateText } from "ai";
import {
  resolveCompactionModel,
  resolveCompactionReasoning,
  selectCompactionModelConfig,
  type CompactionModelConfig,
} from "./compaction-model";

const GEMINI_REASONING_OVERRIDE = {
  defaultLevel: "medium",
  requests: {
    off: { reasoning_effort: "none" },
    minimal: { reasoning_effort: "minimal" },
    low: { reasoning_effort: "low" },
    medium: { reasoning_effort: "medium" },
    high: { reasoning_effort: "high" },
  },
} as const;

function customModel(
  overrides: Partial<CompactionModelConfig> = {},
): CompactionModelConfig {
  return {
    id: "chat-model",
    providerId: "custom",
    apiFormat: "openai-chat",
    baseUrl: "http://127.0.0.1:18989/v1",
    apiKey: "test-key",
    headers: null,
    model: "gemini-neon",
    pricing: null,
    providerOptions: null,
    contextWindow: 1_000_000,
    discoveredContextWindow: null,
    discoveredCapabilities: null,
    reasoningOverride: GEMINI_REASONING_OVERRIDE,
    ...overrides,
  };
}

function mockOpenAIChatFetch() {
  const bodies: Array<Record<string, unknown>> = [];
  const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
    const raw = typeof init?.body === "string" ? init.body : "{}";
    bodies.push(JSON.parse(raw) as Record<string, unknown>);
    return new Response(
      JSON.stringify({
        id: "chatcmpl-test",
        object: "chat.completion",
        created: 1,
        model: "gemini-flash-lite",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "Compact summary." },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  });
  vi.stubGlobal("fetch", fetchMock);
  return { bodies, fetchMock };
}

describe("compaction model selection and non-thinking configuration", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("prefers the task model when its context window covers the chat window", () => {
    const chat = customModel({ id: "neon", model: "gemini-neon", contextWindow: 1_000_000 });
    const task = customModel({ id: "lite", model: "gemini-flash-lite", contextWindow: 1_000_000 });

    expect(selectCompactionModelConfig(chat, 1_000_000, task).id).toBe("lite");
  });

  it("stays on the chat model when task model is absent, smaller, unknown-window, or below input/output budget", () => {
    const chat = customModel({ id: "neon", model: "gemini-neon", contextWindow: 1_000_000 });
    const smallTask = customModel({ id: "small", model: "local-8k", contextWindow: 8_192 });
    const unknownTask = customModel({ id: "unknown", model: "custom-model", contextWindow: null });
    const narrowInputTask = customModel({
      id: "narrow-input",
      model: "narrow-model",
      contextWindow: 1_000_000,
      discoveredCapabilities: { maxInputTokens: 200_000 },
    });
    const narrowOutputTask = customModel({
      id: "narrow-output",
      model: "narrow-output",
      contextWindow: 1_000_000,
      discoveredCapabilities: { maxOutputTokens: 1_024 },
    });

    expect(selectCompactionModelConfig(chat, 1_000_000, null).id).toBe("neon");
    expect(selectCompactionModelConfig(chat, 1_000_000, smallTask).id).toBe("neon");
    expect(selectCompactionModelConfig(chat, 1_000_000, unknownTask).id).toBe("neon");
    expect(
      selectCompactionModelConfig(chat, 1_000_000, narrowInputTask, {
        inputTokens: 800_000,
        summaryOutputTokens: 4_096,
      }).id,
    ).toBe("neon");
    expect(
      selectCompactionModelConfig(chat, 1_000_000, narrowOutputTask, {
        inputTokens: 800_000,
        summaryOutputTokens: 4_096,
      }).id,
    ).toBe("neon");

    // Preserves per-user resolved chatModelConfig when IDs match.
    const sameIdTask = customModel({ id: "neon", apiKey: "shared-key" });
    const perUserChat = customModel({ id: "neon", apiKey: "user-key" });
    expect(
      selectCompactionModelConfig(perUserChat, 1_000_000, sameIdTask).apiKey,
    ).toBe("user-key");
  });

  it("selects off, then minimal/low, and omits reasoning on unsupported formats", () => {
    expect(resolveCompactionReasoning(customModel())).toEqual({
      reasoningLevel: "off",
      reasoningRequest: { reasoning_effort: "none" },
    });

    const lowOnly = customModel({
      reasoningOverride: {
        defaultLevel: "medium",
        requests: {
          low: { reasoning_effort: "low" },
          medium: { reasoning_effort: "medium" },
          high: { reasoning_effort: "high" },
        },
      },
    });
    expect(resolveCompactionReasoning(lowOnly)).toEqual({
      reasoningLevel: "low",
      reasoningRequest: { reasoning_effort: "low" },
    });

    expect(
      resolveCompactionReasoning(
        customModel({ apiFormat: "anthropic-messages" }),
      ),
    ).toEqual({});

    expect(
      resolveCompactionReasoning(
        customModel({ providerId: "bedrock", apiFormat: "auto" }),
      ),
    ).toEqual({});
  });

  it("sends task model with reasoning_effort=none on the wire instead of high thinking", async () => {
    const { bodies } = mockOpenAIChatFetch();
    const chat = customModel({ id: "neon", model: "gemini-neon" });
    const task = customModel({ id: "lite", model: "gemini-flash-lite" });

    const resolved = resolveCompactionModel({
      chatModelConfig: chat,
      chatContextWindow: 1_000_000,
      taskModelConfig: task,
      chatId: "chat-1",
      fallbackModel: {} as LanguageModelV4,
      fallbackProviderOptions: undefined,
    });

    expect(resolved.modelConfig.model).toBe("gemini-flash-lite");

    const result = await generateText({
      model: resolved.model,
      prompt: "Summarize this conversation.",
      providerOptions: resolved.providerOptions,
      maxRetries: 0,
    });

    expect(result.text).toBe("Compact summary.");
    expect(bodies).toHaveLength(1);
    expect(bodies[0].model).toBe("gemini-flash-lite");
    expect(bodies[0].reasoning_effort).toBe("none");
  });

  it("strips high thinking on chat-model fallback when no task model is configured", async () => {
    const { bodies } = mockOpenAIChatFetch();
    const chat = customModel({ id: "neon", model: "gemini-neon" });

    const resolved = resolveCompactionModel({
      chatModelConfig: chat,
      chatContextWindow: 1_000_000,
      taskModelConfig: null,
      chatId: "chat-1",
      fallbackModel: {} as LanguageModelV4,
      fallbackProviderOptions: undefined,
    });

    await generateText({
      model: resolved.model,
      prompt: "Summarize this conversation.",
      providerOptions: resolved.providerOptions,
      maxRetries: 0,
    });

    expect(bodies).toHaveLength(1);
    expect(bodies[0].model).toBe("gemini-neon");
    expect(bodies[0].reasoning_effort).toBe("none");
  });

  it("falls back safely if the task model configuration is invalid", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { bodies } = mockOpenAIChatFetch();
    const chat = customModel({ id: "neon", model: "gemini-neon" });
    const brokenTask = customModel({
      id: "broken-task",
      model: "gemini-flash-lite",
      baseUrl: "not-a-valid-url",
    });

    const resolved = resolveCompactionModel({
      chatModelConfig: chat,
      chatContextWindow: 1_000_000,
      taskModelConfig: brokenTask,
      chatId: "chat-1",
      fallbackModel: {} as LanguageModelV4,
      fallbackProviderOptions: undefined,
    });

    expect(warn).toHaveBeenCalledOnce();
    expect(resolved.modelConfig.id).toBe("neon");

    await generateText({
      model: resolved.model,
      prompt: "Summarize this conversation.",
      providerOptions: resolved.providerOptions,
      maxRetries: 0,
    });
    expect(bodies[0].model).toBe("gemini-neon");
    expect(bodies[0].reasoning_effort).toBe("none");
  });
});
