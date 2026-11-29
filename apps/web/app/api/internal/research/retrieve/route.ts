import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { createSearxngSearchProvider, fetchUrl, webSearch } from "@yoloyash/web-basics";

const inputSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("search"), query: z.string().min(1).max(30000), limit: z.number().int().min(1).max(10) }).strict(),
  z.object({ kind: z.literal("fetch"), url: z.string().url() }).strict(),
]);

export async function POST(request: Request) {
  const expected = Buffer.from(`Bearer ${process.env.DEEP_RESEARCH_TOKEN ?? ""}`);
  const actual = Buffer.from(request.headers.get("authorization") ?? "");
  if (!process.env.DEEP_RESEARCH_TOKEN || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return new Response("Unauthorized", {status: 401});
  }
  const input = inputSchema.safeParse(await request.json().catch(() => null));
  if (!input.success) return new Response("Invalid retrieval request", {status: 400});
  try {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]);
    const result = input.data.kind === "search"
      ? await webSearch({ query: input.data.query, limit: input.data.limit, signal }, createSearxngSearchProvider(process.env.SEARXNG_URL))
      : await fetchUrl({ url: input.data.url, maxLength: 20000, signal });
    if ("kind" in result && result.kind === "image") return new Response("Text source required", {status: 422});
    return Response.json(result);
  } catch (error) {
    if (error instanceof Error && (error.name === "ValidationError" || error.message === "Body too large")) {
      return new Response("Source rejected by retrieval policy", {status: 403});
    }
    return new Response("Source retrieval failed", {status: 502});
  }
}
