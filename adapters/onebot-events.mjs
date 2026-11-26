import { safeCode } from '../core/errors.mjs';

export function startOneBotEvents({ endpoint, token, adapter, brain, log, Socket = WebSocket }) {
  let connection;
  let reconnect;
  let stopped = false;
  let retries = 0;
  let pending = 0;
  let work = Promise.resolve();
  const start = () => {
    if (stopped) return;
    const socket = new Socket(endpoint, { headers: { Authorization: 'Bearer ' + token } });
    connection = socket;
    socket.addEventListener('open', () => log('onebot_ws_connected'));
    socket.addEventListener('message', message => {
      if (stopped || connection !== socket) return;
      retries = 0;
      if (typeof message.data !== 'string' || Buffer.byteLength(message.data) > 128 * 1024 || pending >= 32) {
        log('onebot_ws_event_overflow');
        socket.close(1008);
        return;
      }
      pending += 1;
      work = work.then(async () => {
        if (stopped) return;
        try {
          const event = await adapter.normalize(JSON.parse(message.data), { authorize: input => brain.accepts(input) });
          if (!stopped) brain.receive(event);
        } catch (error) {
          log('onebot_ws_event_failed', { code: safeCode(error) });
        }
      }).finally(() => { pending -= 1; });
    });
    socket.addEventListener('error', () => log('onebot_ws_connection_error'));
    socket.addEventListener('close', () => {
      if (stopped || socket !== connection) return;
      const wait = Math.min(60_000, 2000 * 2 ** Math.min(retries, 5));
      retries += 1;
      reconnect = setTimeout(start, wait);
    });
  };
  start();
  return async () => {
    stopped = true;
    clearTimeout(reconnect);
    connection?.close();
    await work;
  };
}
