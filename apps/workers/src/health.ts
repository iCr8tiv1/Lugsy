import { createServer, type Server } from 'node:http';

export interface WorkerHealth {
  status: 'ok' | 'stalled';
  /** Seconds since the relay last finished a pass. */
  secondsSinceRelayPass: number;
  release?: string;
}

/** Healthy while the relay keeps finishing passes; an idle relay still passes every RELAY_IDLE_MS. */
export function workerHealth(
  lastPassAt: number,
  now: number,
  maxAgeSeconds: number,
  release?: string,
): WorkerHealth {
  const secondsSinceRelayPass = Math.max(0, Math.round((now - lastPassAt) / 1000));
  return {
    status: secondsSinceRelayPass <= maxAgeSeconds ? 'ok' : 'stalled',
    secondsSinceRelayPass,
    ...(release ? { release } : {}),
  };
}

/**
 * A tiny HTTP server for the host's health check: GET /health answers 200 while the relay is passing
 * and 503 once it stalls. Nothing else is served; the workers take no traffic.
 */
export function startHealthServer(port: number, check: () => WorkerHealth): Server {
  const server = createServer((req, res) => {
    if (req.method !== 'GET' || (req.url ?? '').split('?')[0] !== '/health') {
      res.writeHead(404, { 'content-type': 'application/json' }).end('{"status":"not_found"}');
      return;
    }
    const health = check();
    res
      .writeHead(health.status === 'ok' ? 200 : 503, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
      })
      .end(JSON.stringify(health));
  });
  server.listen(port);
  return server;
}
