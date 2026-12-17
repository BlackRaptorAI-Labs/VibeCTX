import { expect, it } from "vitest";
import { createServer } from "node:http";
import { fetchUrl } from "../src/fetcher.js";
it("cancels a never-ending error response before returning with a shared dispatcher", async () => {
  let closed!: () => void;
  const connectionClosed = new Promise<void>((resolve) => { closed = resolve; });
  const server = createServer((_request, response) => {
    response.writeHead(404, { "content-type": "text/plain" }); response.write("error");
    response.once("close", closed);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  let timer: NodeJS.Timeout | undefined;
  try {
    const port = (server.address() as { port: number }).port;
    expect(await fetchUrl(`http://127.0.0.1:${port}/docs`, { maxBytes: 100, allowInternalHosts: true, strictDns: true, lookup: async () => [{ address: "127.0.0.1", family: 4 }] })).toMatchObject({ status: "miss", httpStatus: 404 });
    await Promise.race([connectionClosed, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("Unread error response left its socket open")), 2000); })]);
  } finally {
    clearTimeout(timer); server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
