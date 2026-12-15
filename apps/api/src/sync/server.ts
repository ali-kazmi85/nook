import type { Server } from 'node:http';
import type { SyncGateway } from './gateway';

/**
 * Routes HTTP upgrades on `server` to the gateway and drops any other upgrade.
 * Without a gateway (no database configured), sync upgrades get 503.
 */
export function attachSyncGateway(server: Server, gateway: SyncGateway | null): void {
  server.on('upgrade', (req, socket, head) => {
    if (gateway?.handleUpgrade(req, socket, head)) return;
    if (!gateway && req.url?.startsWith('/api/sync/')) {
      socket.end(
        'HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
      );
      return;
    }
    socket.destroy();
  });
}
