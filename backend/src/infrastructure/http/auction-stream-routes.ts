import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AuctionService } from "../../application/auctions.js";
import type { SseEventSink, SseHub } from "../sse/sse-hub.js";

const idParamsSchema = z.object({ id: z.string().uuid() });
const DEFAULT_HEARTBEAT_MS = 15_000;

type SseWriter = (event: string, data: unknown) => boolean;

interface PendingSseEvent {
  event: string;
  data: unknown;
}

/**
 * Buffers hub events until the HTTP response is hijacked and the snapshot has
 * been written, so clients always receive `snapshot` before live events (§5.3).
 */
class BufferedSseSink implements SseEventSink {
  private readonly pending: PendingSseEvent[] = [];
  private writer: SseWriter | null = null;
  private closed = false;

  send(event: string, data: unknown): boolean {
    if (this.closed) return false;
    if (!this.writer) {
      this.pending.push({ event, data });
      return true;
    }
    return this.writer(event, data);
  }

  attach(writer: SseWriter): void {
    this.writer = writer;
  }

  flush(): boolean {
    if (!this.writer) return false;
    const writer = this.writer;
    for (const item of this.pending.splice(0)) {
      if (!writer(item.event, item.data)) {
        this.closed = true;
        return false;
      }
    }
    return true;
  }

  close(): void {
    this.closed = true;
    this.pending.length = 0;
  }
}

export interface AuctionStreamRoutesDeps {
  auctions: AuctionService;
  hub: SseHub;
  heartbeatMs?: number;
}

/**
 * Public read-only auction stream (§5.3, §7): one snapshot on connect, then
 * `bid`/`status`/`viewers` events plus a heartbeat comment. Reconnection is
 * handled by EventSource; every new connection gets a fresh snapshot, so no
 * Last-Event-ID replay is needed.
 */
export function registerAuctionStreamRoutes(
  app: FastifyInstance,
  deps: AuctionStreamRoutesDeps,
): void {
  const cleanups = new Set<() => void>();
  const heartbeatMs = deps.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;

  app.addHook("onClose", (_instance, done) => {
    for (const cleanup of [...cleanups]) {
      cleanup();
    }
    done();
  });

  app.get(
    "/api/auctions/:id/stream",
    { schema: { params: idParamsSchema } },
    async (request, reply) => {
      const { id } = request.params as z.infer<typeof idParamsSchema>;
      const sink = new BufferedSseSink();
      const unsubscribe = deps.hub.subscribe(id, sink);

      let cleaned = false;
      let hijacked = false;
      let heartbeat: NodeJS.Timeout | undefined;

      const cleanup = (): void => {
        if (cleaned) return;
        cleaned = true;
        if (heartbeat) clearInterval(heartbeat);
        sink.close();
        unsubscribe();
        deps.hub.notifyViewersChanged(id);
        cleanups.delete(cleanup);
        if (hijacked && !reply.raw.writableEnded) {
          reply.raw.end();
        }
      };

      cleanups.add(cleanup);
      request.raw.on("aborted", cleanup);

      try {
        // Count this pending connection immediately; the snapshot carries the
        // same number and the queued `viewers` event keeps other clients exact.
        deps.hub.notifyViewersChanged(id);
        const snapshot = await deps.auctions.getStreamSnapshot(id, deps.hub.viewerCount(id));
        if (cleaned) return;

        reply.hijack();
        hijacked = true;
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
        reply.raw.on("error", cleanup);
        reply.raw.on("close", cleanup);

        const writeEvent: SseWriter = (event, data) => {
          if (reply.raw.writableEnded || reply.raw.destroyed) return false;
          reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data) ?? "null"}\n\n`);
          return true;
        };

        sink.attach(writeEvent);
        if (!writeEvent("snapshot", snapshot) || !sink.flush()) {
          cleanup();
          return;
        }

        heartbeat = setInterval(() => {
          if (!reply.raw.writableEnded && !reply.raw.destroyed) {
            reply.raw.write(": heartbeat\n\n");
          }
        }, heartbeatMs);
        heartbeat.unref?.();
      } catch (error) {
        cleanup();
        throw error;
      }
    },
  );
}
