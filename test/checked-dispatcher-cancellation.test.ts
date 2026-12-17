import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Agent, Dispatcher, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { checkedDispatcher } from "../src/checked-dispatcher.js";

let original: Dispatcher;
let caller: Agent;

beforeEach(() => {
  original = getGlobalDispatcher();
  caller = new Agent();
  setGlobalDispatcher(caller);
});

afterEach(async () => {
  setGlobalDispatcher(original);
  vi.restoreAllMocks();
  await caller.destroy();
});

const target = "https://localhost:443/docs";
const addresses = [{ address: "127.0.0.1", family: 4 }, { address: "::1", family: 6 }];
const request: Dispatcher.DispatchOptions = { origin: "https://localhost:443", path: "/docs", method: "GET" };

describe("checked caller-owned Agent retry boundaries", () => {
  it("does not try another checked address when the caller cancels before a connection error", async () => {
    const controller = new AbortController();
    const error = Object.assign(new Error("Fixture connection refused after cancellation"), { code: "ECONNREFUSED" });
    const receivedError = vi.fn();
    const destroy = vi.spyOn(caller, "destroy");
    const dispatch = vi.spyOn(caller, "dispatch").mockImplementation((_request, handler) => {
      controller.abort();
      handler.onError!(error);
      return true;
    });
    const wrapper = checkedDispatcher(target, addresses, controller.signal)!;
    expect(wrapper).not.toBe(caller);
    wrapper.dispatch(request, { onError: receivedError });
    expect(dispatch).toHaveBeenCalledOnce();
    expect(String(dispatch.mock.calls[0]![0].origin)).toBe("https://127.0.0.1");
    expect(receivedError).toHaveBeenCalledExactlyOnceWith(error);
    await wrapper.destroy();
    expect(destroy).not.toHaveBeenCalled();
    expect(caller.destroyed).toBe(false);
  });

  it.each(["onHeaders", "onResponseStart"] as const)("does not replay after %s even if a retryable error follows", async (responseCallback) => {
    const error = Object.assign(new Error("Fixture timeout after response started"), { code: "ETIMEDOUT" });
    const receivedError = vi.fn();
    const receivedResponse = vi.fn(() => true);
    const responseController = {} as Dispatcher.DispatchController;
    const destroy = vi.spyOn(caller, "destroy");
    const dispatch = vi.spyOn(caller, "dispatch").mockImplementation((_request, handler) => {
      if (responseCallback === "onHeaders") {
        handler.onHeaders!(200, [], () => {}, "OK");
        handler.onError!(error);
      } else {
        handler.onResponseStart!(responseController, 200, {}, "OK");
        handler.onResponseError!(responseController, error);
      }
      return true;
    });
    const wrapper = checkedDispatcher(target, addresses)!;
    const handler = responseCallback === "onHeaders" ? { onHeaders: receivedResponse, onError: receivedError }
      : { onResponseStart: receivedResponse, onResponseError: receivedError };
    wrapper.dispatch(request, handler);
    expect(receivedResponse).toHaveBeenCalledOnce();
    expect(dispatch).toHaveBeenCalledOnce();
    if (responseCallback === "onHeaders") expect(receivedError).toHaveBeenCalledExactlyOnceWith(error);
    else expect(receivedError).toHaveBeenCalledExactlyOnceWith(responseController, error);
    await wrapper.close();
    await wrapper.destroy();
    expect(destroy).not.toHaveBeenCalled();
    expect(caller.destroyed).toBe(false);
  });
});
