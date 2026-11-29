import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({session: vi.fn(), chat: vi.fn(), stream: vi.fn(), generation: vi.fn(), control: vi.fn(), cancel: vi.fn(), complete: vi.fn()}));
vi.mock("@/lib/auth/server", () => ({auth: {api: {getSession: mocks.session}}}));
vi.mock("@/lib/db/chats", () => ({getChat: mocks.chat, getActiveStreamId: mocks.stream}));
vi.mock("@/lib/db/chatTurns", () => ({getChatGeneration: mocks.generation, getLatestChatGeneration: mocks.generation, completeChatStream: mocks.complete}));
vi.mock("@/lib/chat/research-config", () => ({controlResearchRequest: mocks.control}));
vi.mock("@/lib/streams/cancel-registry", () => ({cancel: mocks.cancel}));
import { POST } from "./route";
const call = () => POST(new Request("http://app/api/chat/chat/stream/cancel", {method: "POST"}), {params: Promise.resolve({id: "chat"})});
beforeEach(() => {
  vi.resetAllMocks();
  mocks.session.mockResolvedValue({user: {id: "alice"}});
  mocks.chat.mockResolvedValue({id: "chat"});
  mocks.stream.mockResolvedValue("stream");
  mocks.generation.mockResolvedValue({clientRequestId: "request", research: {mode: "new"}});
  mocks.control.mockResolvedValue({status: "cancelled"});
  mocks.cancel.mockReturnValue(true);
});

it("keeps the local generation running when worker cancellation is unacknowledged, so Stop can be retried", async () => {
  mocks.control.mockRejectedValueOnce(new Error("Worker offline"));
  expect((await call()).status).toBe(503);
  expect(mocks.cancel).not.toHaveBeenCalled();
  expect(mocks.complete).not.toHaveBeenCalled();
  expect((await call()).status).toBe(204);
  expect(mocks.cancel).toHaveBeenCalledOnce();
});

it("stops the exact persisted resume target after an app restart", async () => {
  mocks.generation.mockResolvedValue({clientRequestId: "resume-request", research: {mode: "resume", jobId: "exact-job"}});
  mocks.cancel.mockReturnValue(false);
  expect((await call()).status).toBe(204);
  expect(mocks.control).toHaveBeenCalledWith({userId: "alice", chatId: "chat", requestId: "resume-request", jobId: "exact-job"}, true);
  expect(mocks.complete).toHaveBeenCalledWith({chatId: "chat", streamId: "stream", status: "aborted"});
});

it("does not contact research for ordinary Continue or Compact operations", async () => {
  mocks.generation.mockResolvedValue({clientRequestId: "ordinary", research: null});
  expect((await call()).status).toBe(204);
  expect(mocks.control).not.toHaveBeenCalled();
});

it("checks the session and chat owner before contacting the worker", async () => {
  mocks.chat.mockResolvedValue(null);
  expect((await call()).status).toBe(404);
  expect(mocks.control).not.toHaveBeenCalled();
});

it("can still stop the saved worker binding after the transport retry deadline expired", async () => {
  mocks.stream.mockResolvedValue(null);
  mocks.generation.mockResolvedValue({clientRequestId: "expired-request", research: {mode: "new"}, status: "error"});
  expect((await call()).status).toBe(204);
  expect(mocks.control).toHaveBeenCalledWith({userId: "alice", chatId: "chat", requestId: "expired-request"}, true);
});
