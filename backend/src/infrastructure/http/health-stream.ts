import type { ServerResponse } from "node:http";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

const DEFAULT_HEALTH_STREAM_INTERVAL_MS = 5000;

export function registerTemporaryHealthStream(
  app: FastifyInstance,
  intervalMs = DEFAULT_HEALTH_STREAM_INTERVAL_MS,
): void {
  const activeStreams = new Set<{ res: ServerResponse; timer: NodeJS.Timeout }>();

  app.addHook("onClose", (_instance, done) => {
    for (const entry of activeStreams) {
      clearInterval(entry.timer);
      if (!entry.res.writableEnded) {
        entry.res.end();
      }
    }
    activeStreams.clear();
    done();
  });

  app.get("/api/health/stream", (request: FastifyRequest, reply: FastifyReply) => {
    reply.hijack();

    const headers: Record<string, string | number | string[]> = {};
    for (const [key, value] of Object.entries(reply.getHeaders())) {
      if (value !== undefined) {
        headers[key] = value;
      }
    }

    reply.raw.writeHead(200, {
      ...headers,
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    let seq = 0;
    const sendTick = (): void => {
      if (reply.raw.writableEnded) return;
      seq += 1;
      const payload = JSON.stringify({
        status: "ok",
        seq,
        time: new Date().toISOString(),
      });
      reply.raw.write(`id: ${seq}\nevent: health\ndata: ${payload}\n\n`);
    };

    sendTick();
    const timer = setInterval(sendTick, intervalMs);
    const entry = { res: reply.raw, timer };
    activeStreams.add(entry);

    const cleanup = (): void => {
      clearInterval(entry.timer);
      activeStreams.delete(entry);
      if (!entry.res.writableEnded) {
        entry.res.end();
      }
    };

    request.raw.on("close", cleanup);
    reply.raw.on("error", cleanup);
  });
}
