import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

export type TestRequestHandler = (
  request: Request,
) => Response | Promise<Response>;

export interface TestHttpServer {
  origin: string;
  close(): Promise<void>;
}

function requestHeaders(request: IncomingMessage): Headers {
  const headers = new Headers();
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    const name = request.rawHeaders[index];
    const value = request.rawHeaders[index + 1];
    if (name !== undefined && value !== undefined) {
      headers.append(name, value);
    }
  }
  return headers;
}

async function requestBody(request: IncomingMessage): Promise<ArrayBuffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const body = Buffer.concat(chunks);
  const copy = new ArrayBuffer(body.byteLength);
  new Uint8Array(copy).set(body);
  return copy;
}

async function sendResponse(
  target: ServerResponse,
  response: Response,
): Promise<void> {
  target.statusCode = response.status;
  for (const [name, value] of response.headers) {
    target.setHeader(name, value);
  }
  target.end(Buffer.from(await response.arrayBuffer()));
}

export async function startTestHttpServer(
  handler: TestRequestHandler,
): Promise<TestHttpServer> {
  const handlerErrors: unknown[] = [];
  let origin = "";
  const server = createServer(async (incoming, outgoing) => {
    try {
      const method = incoming.method ?? "GET";
      const init: RequestInit = {
        method,
        headers: requestHeaders(incoming),
      };
      if (method !== "GET" && method !== "HEAD") {
        init.body = await requestBody(incoming);
      }
      const request = new Request(
        new URL(incoming.url ?? "/", origin),
        init,
      );
      await sendResponse(outgoing, await handler(request));
    } catch (error) {
      handlerErrors.push(error);
      if (!outgoing.headersSent) {
        outgoing.statusCode = 500;
      }
      outgoing.end();
    }
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      reject(error);
    };
    server.once("error", onError);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", onError);
      resolve();
    });
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close();
    throw new Error("Test HTTP server did not bind to a TCP port.");
  }
  origin = `http://127.0.0.1:${address.port}`;

  return {
    origin,
    async close(): Promise<void> {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error === undefined) {
            resolve();
          } else {
            reject(error);
          }
        });
      });
      if (handlerErrors.length > 0) {
        throw handlerErrors[0];
      }
    },
  };
}

export async function closeTestHttpServers(
  servers: TestHttpServer[],
): Promise<void> {
  const results = await Promise.allSettled(
    servers.splice(0).map(async (server) => server.close()),
  );
  const failure = results.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (failure !== undefined) {
    throw failure.reason;
  }
}
