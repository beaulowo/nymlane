import { createServer, type IncomingMessage, type Server } from 'node:http';
import { MAX_OHTTP_REQUEST_BYTES } from './protocol.js';

/**
 * Serves a fetch-style handler on node:http. Only method, path and content-type are passed
 * on, so the handler never sees the peer address, cookies or forwarding headers.
 */
export function serveFetchHandler(handler: (request: Request) => Promise<Response>, port: number, host?: string): Server {
  const server = createServer(async (req, res) => {
    try {
      const body = req.method === 'POST' ? await readBounded(req, MAX_OHTTP_REQUEST_BYTES) : undefined;
      if (body === null) {
        res.writeHead(413).end();
        return;
      }
      const contentType = req.headers['content-type'];
      const request = new Request(new URL(req.url ?? '/', 'http://local'), {
        method: req.method,
        headers: contentType ? { 'content-type': contentType } : {},
        body,
      });
      const response = await handler(request);
      const headers: Record<string, string> = {};
      response.headers.forEach((value, key) => (headers[key] = value));
      res.writeHead(response.status, headers);
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  server.requestTimeout = 90_000;
  server.headersTimeout = 10_000;
  server.listen(port, host ?? '127.0.0.1');
  return server;
}

async function readBounded(req: IncomingMessage, max: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(req.headers['content-length'] ?? 0) > max) {
    req.resume();
    return null;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > max) {
      req.destroy();
      return null;
    }
    chunks.push(chunk);
  }
  const out = new Uint8Array(size);
  out.set(Buffer.concat(chunks));
  return out;
}
