import "server-only";
import type {
  LanguageModelV4,
  SharedV4ProviderOptions,
} from "@ai-sdk/provider";
import {
  modelSupportsChatReasoningLevel,
  type ChatReasoningLevel,
  type ModelReasoningLevel,
} from "@overtchat/shared";
import type { ModelConfigRow } from "@/lib/db/modelConfigs";
import {
  readReasoningOverride,
  type ReasoningRequestFields,
} from "@/lib/model-config/reasoning-override";
import {
  resolveModelCapabilities,
  resolveModelContextWindow,
} from "@/lib/providers/server/model-catalog";
import {
  createConfiguredLanguageModel,
  getProviderAdapter,
} from "@/lib/providers/server/registry";

export type CompactionModelConfig = Pick<
  ModelConfigRow,
  | "id"
  | "providerId"
  | "apiFormat"
  | "baseUrl"
  | "apiKey"
  | "headers"
  | "model"
  | "pricing"
  | "providerOptions"
  | "contextWindow"
  | "discoveredContextWindow"
  | "discoveredCapabilities"
  | "reasoningOverride"
>;

export interface CompactionContextBudget {
  inputTokens: number;
  summaryOutputTokens: number;
}

export interface ResolvedCompactionModel {
  model: LanguageModelV4;
  providerOptions: SharedV4ProviderOptions | undefined;
  modelConfig: CompactionModelConfig;
}

const FAST_REASONING_LEVELS: readonly ModelReasoningLevel[] = [
  "off",
  "minimal",
  "low",
];

/**
 * Prefer the configured task model for compaction when its context window and
 * input/output token limits cover the chat model's compaction budget (so chunks
 * sized for the chat model cannot overflow the summarizer). Otherwise stay on
 * the chat model.
 */
export function selectCompactionModelConfig(
  chatModelConfig: CompactionModelConfig,
  chatContextWindow: number | undefined,
  taskModelConfig: CompactionModelConfig | null,
  chatBudget?: CompactionContextBudget,
): CompactionModelConfig {
  if (!taskModelConfig) return chatModelConfig;
  // Preserve chatModelConfig (including per-user credentials) when both point
  // to the same configured model.
  if (taskModelConfig.id === chatModelConfig.id) return chatModelConfig;
  if (chatContextWindow === undefined) return taskModelConfig;

  const taskContextWindow = resolveModelContextWindow(
    taskModelConfig.contextWindow,
    taskModelConfig.discoveredContextWindow,
    taskModelConfig.providerId,
    taskModelConfig.model,
  );
  if (
    taskContextWindow === undefined ||
    taskContextWindow < chatContextWindow
  ) {
    return chatModelConfig;
  }

  if (chatBudget) {
    const taskCapabilities = resolveModelCapabilities(
      taskModelConfig.discoveredCapabilities,
      taskModelConfig.providerId,
      taskModelConfig.model,
      taskModelConfig.reasoningOverride,
    );
    if (
      taskCapabilities?.maxInputTokens !== undefined &&
      taskCapabilities.maxInputTokens < chatBudget.inputTokens
    ) {
      return chatModelConfig;
    }
    if (
      taskCapabilities?.maxOutputTokens !== undefined &&
      taskCapabilities.maxOutputTokens < chatBudget.summaryOutputTokens
    ) {
      return chatModelConfig;
    }
  }

  return taskModelConfig;
}

/**
 * Choose the fastest supported thinking setting ("off", then "minimal", then
 * "low") for compaction summaries. Returns empty when the model or endpoint
 * does not advertise a lower level, avoiding unknown request fields.
 */
export function resolveCompactionReasoning(
  modelConfig: CompactionModelConfig,
): {
  reasoningLevel?: ChatReasoningLevel;
  reasoningRequest?: ReasoningRequestFields;
} {
  try {
    if (!getProviderAdapter(modelConfig.providerId).acceptsReasoningLevel) {
      return {};
    }
  } catch {
    return {};
  }
  if (
    modelConfig.providerId === "custom" &&
    modelConfig.apiFormat !== "openai-chat"
  ) {
    return {};
  }

  const capabilities = resolveModelCapabilities(
    modelConfig.discoveredCapabilities,
    modelConfig.providerId,
    modelConfig.model,
    modelConfig.reasoningOverride,
  );
  const override = readReasoningOverride(modelConfig.reasoningOverride);

  for (const level of FAST_REASONING_LEVELS) {
    if (
      modelSupportsChatReasoningLevel(capabilities, level) &&
      (!override || level in override.requests)
    ) {
      return {
        reasoningLevel: level,
        reasoningRequest: override?.requests[level],
      };
    }
  }
  return {};
}

function buildCompactionModel(
  modelConfig: CompactionModelConfig,
  chatId: string,
): ResolvedCompactionModel {
  const { reasoningLevel, reasoningRequest } =
    resolveCompactionReasoning(modelConfig);
  const configured = createConfiguredLanguageModel({
    providerId: modelConfig.providerId,
    apiFormat: modelConfig.apiFormat,
    baseUrl: modelConfig.baseUrl,
    apiKey: modelConfig.apiKey,
    headers: modelConfig.headers,
    chatId,
    model: modelConfig.model,
    providerOptions: modelConfig.providerOptions,
    ...(reasoningLevel ? { reasoningLevel } : {}),
    ...(reasoningRequest ? { reasoningRequest } : {}),
  });
  return {
    model: configured.model,
    providerOptions: configured.providerOptions,
    modelConfig,
  };
}

/**
 * Instantiate a fast, low/no-thinking model for compaction so summarizing
 * long context does not inherit a chat turn's high reasoning effort.
 */
export function resolveCompactionModel(input: {
  chatModelConfig: CompactionModelConfig;
  chatContextWindow: number | undefined;
  chatBudget?: CompactionContextBudget;
  taskModelConfig: CompactionModelConfig | null;
  chatId: string;
  fallbackModel: LanguageModelV4;
  fallbackProviderOptions: SharedV4ProviderOptions | undefined;
}): ResolvedCompactionModel {
  const preferred = selectCompactionModelConfig(
    input.chatModelConfig,
    input.chatContextWindow,
    input.taskModelConfig,
    input.chatBudget,
  );

  try {
    return buildCompactionModel(preferred, input.chatId);
  } catch (error) {
    console.warn(
      `[chat-compaction] Failed to configure compaction model ${JSON.stringify(preferred.model)}; falling back:`,
      error,
    );
  }

  if (preferred.id !== input.chatModelConfig.id) {
    try {
      return buildCompactionModel(input.chatModelConfig, input.chatId);
    } catch (error) {
      console.warn(
        `[chat-compaction] Failed to configure chat model without thinking for compaction; using active chat model:`,
        error,
      );
    }
  }

  return {
    model: input.fallbackModel,
    providerOptions: input.fallbackProviderOptions,
    modelConfig: input.chatModelConfig,
  };
}
