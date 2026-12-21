import { createServer } from 'node:http';
import { once } from 'node:events';

// A fresh origin per trial, including memory replays. Only the current
// input is served. Keep the large body off the automation connection.
export async function serveInput(bytes) {
  const server = createServer((request, response) => {
    if (
      request.method !== 'GET' ||
      request.headers.host !== server.address().address + ':' + server.address().port ||
      request.url !== '/input'
    ) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': bytes.length,
      'cache-control': 'no-store',
    });
    response.end(bytes);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    origin: 'http://127.0.0.1:' + server.address().port,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}
