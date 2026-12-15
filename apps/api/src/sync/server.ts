import type { Server } from 'node:http';
import type { SyncGateway } from './gateway';

/** Routes HTTP upgrades on `server` to the gateway and drops any other upgrade. */
export function attachSyncGateway(server: Server, gateway: SyncGateway): void {
  server.on('upgrade', (req, socket, head) => {
    if (!gateway.handleUpgrade(req, socket, head)) socket.destroy();
  });
}
