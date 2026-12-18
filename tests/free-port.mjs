import net from 'node:net';

// Reserves an OS-assigned free port by binding port 0 and immediately releasing it, so
// every test binds a port the OS hands out instead of a shared hardcoded constant that
// can collide (EADDRINUSE) with another suite or a leftover service. The brief gap
// between release and rebinding is the standard trade-off for tests that must pass the
// port to a server started through its environment (CONTENT_ENGINE_API_PORT).
export async function findFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

// Binds an in-process HTTP server (for example a mock provider) to an OS-assigned free
// port and resolves with the bound port; no rebinding gap at all here because the same
// server keeps the port it received.
export async function listenOnFreePort(server, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => resolve(server.address().port));
  });
}