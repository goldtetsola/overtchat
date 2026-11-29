import {beforeEach, expect, it, vi} from "vitest";
const mocks = vi.hoisted(() => ({session: vi.fn(), chat: vi.fn(), stream: vi.fn(), generation: vi.fn(), has: vi.fn(), control: vi.fn(), run: vi.fn(), fail: vi.fn(), messages: vi.fn(), parse: vi.fn(), redis: vi.fn()}));
vi.mock("@/lib/auth/server", () => ({auth: {api: {getSession: mocks.session}}}));
vi.mock("@/lib/db/chats", () => ({getChat: mocks.chat, getActiveStreamId: mocks.stream, getMessages: mocks.messages}));
vi.mock("@/lib/db/chatTurns", () => ({getChatGeneration: mocks.generation, failChatStream: mocks.fail}));
vi.mock("@/lib/db/modelConfigs", () => ({listModelConfigs: vi.fn()}));
vi.mock("@/lib/chat/research-config", () => ({controlResearchRequest: mocks.control}));
vi.mock("@/lib/chat/request", () => ({parseChatRequest: mocks.parse}));
vi.mock("@/lib/chat/run", () => ({runChat: mocks.run, chatErrorResponse: () => new Response("Recovery unavailable", {status: 503})}));
vi.mock("@/lib/streams/cancel-registry", () => ({has: mocks.has}));
vi.mock("@/lib/streams/http", () => ({resumeChatStreamResponse: mocks.redis}));
import {GET} from "./route";
const call = () => GET(new Request("http://app/api/chat/chat/stream"), {params: Promise.resolve({id: "chat"})});
beforeEach(() => {
  vi.resetAllMocks();
  mocks.session.mockResolvedValue({user: {id: "alice"}});
  mocks.chat.mockResolvedValue({id: "chat", modelConfigId: "model"});
  mocks.stream.mockResolvedValue("original-stream");
  mocks.generation.mockResolvedValue({research: {mode: "new"}, clientRequestId: "original-request"});
  mocks.control.mockResolvedValue({id: "exact-job"});
  mocks.messages.mockResolvedValue([{id: "user", role: "user", parts: [{type: "text", text: "/research Question"}]}]);
  mocks.parse.mockResolvedValue({parsed: true});
  mocks.run.mockResolvedValue(new Response("Recovered stream"));
});

it("the browser's normal reconnect restarts delivery for the same native generation and worker job", async () => {
  expect((await call()).status).toBe(200);
  expect(mocks.run).toHaveBeenCalledWith(expect.any(Request), {id: "alice"}, {parsed: true}, {researchRecovery: {streamId: "original-stream", jobId: "exact-job"}});
  expect(mocks.fail).not.toHaveBeenCalled();
  expect(mocks.redis).not.toHaveBeenCalled();
});

it("uses a persisted resume target even if the worker alias was never created", async () => {
  mocks.generation.mockResolvedValue({research: {mode: "resume", jobId: "persisted-job"}, clientRequestId: "unbound-alias"});
  expect((await call()).status).toBe(200);
  expect(mocks.control).not.toHaveBeenCalled();
  expect(mocks.run).toHaveBeenCalledWith(expect.any(Request), expect.anything(), expect.anything(), {researchRecovery: {streamId: "original-stream", jobId: "persisted-job"}});
});

it("keeps Stop available when recovery cannot reach the worker", async () => {
  mocks.control.mockRejectedValue(new Error("Worker offline"));
  expect((await call()).status).toBe(503);
  expect(mocks.fail).not.toHaveBeenCalled();
});
