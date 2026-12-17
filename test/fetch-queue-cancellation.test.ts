import { afterEach, expect, it, vi } from "vitest";
import { FETCH_CONCURRENCY_LIMIT, fetchUrl } from "../src/fetcher.js";

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
afterEach(() => { vi.unstubAllGlobals(); });

it("cancels a queued production fetch before occupied slots finish, without DNS or a request", async () => {
  let announceHeld!: () => void;
  const allHeld = new Promise<void>((resolve) => { announceHeld = resolve; });
  const releaseResponses: (() => void)[] = [];
  const send = vi.fn(async () => {
    if (releaseResponses.length < FETCH_CONCURRENCY_LIMIT) {
      return await new Promise<Response>((resolve) => {
        releaseResponses.push(() => resolve(new Response("held documentation")));
        if (releaseResponses.length === FETCH_CONCURRENCY_LIMIT) announceHeld();
      });
    }
    return new Response("later documentation");
  });
  vi.stubGlobal("fetch", send);
  const held = Array.from({ length: FETCH_CONCURRENCY_LIMIT }, (_, i) =>
    fetchUrl(`https://docs.example.com/held-${i}`, { maxBytes: 1000, lookup: publicLookup }));
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await allHeld;
    const controller = new AbortController();
    const cancelledLookup = vi.fn(publicLookup);
    const cancelled = fetchUrl("https://docs.example.com/cancelled", {
      maxBytes: 1000, lookup: cancelledLookup, operationSignal: controller.signal,
    });
    controller.abort();
    const result = await Promise.race([
      cancelled,
      new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error("cancelled fetch is still waiting behind held slots")), 250); }),
    ]);
    clearTimeout(timeout);
    expect(result.status).toBe("miss");
    expect(cancelledLookup).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(FETCH_CONCURRENCY_LIMIT);

    const survivorLookup = vi.fn(publicLookup);
    const survivor = fetchUrl("https://docs.example.com/survivor", { maxBytes: 1000, lookup: survivorLookup });
    await Promise.resolve();
    expect(survivorLookup).not.toHaveBeenCalled();
    releaseResponses[0]!();
    expect((await survivor).status).toBe("ok");
    expect(survivorLookup).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(FETCH_CONCURRENCY_LIMIT + 1);
  } finally {
    clearTimeout(timeout);
    for (const release of releaseResponses) release();
    await Promise.allSettled(held);
  }
});
