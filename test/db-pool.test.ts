// The database pool tries again when the database can't be reached for a moment.
import net from "node:net";
import { expect, it } from "vitest";
import { RetryingPool } from "../src/lib/db-pool.js";

const databaseUrl = process.env.DATABASE_URL!;

/** A port nothing listens on. */
async function freePort() {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

it("connects once the database is back, and runs the query once", async () => {
  const target = new URL(databaseUrl);
  const port = await freePort();
  const url = new URL(databaseUrl);
  url.hostname = "127.0.0.1";
  url.port = String(port);
  const pool = new RetryingPool({ connectionString: url.toString() }, [200, 200, 200, 200, 200]);

  // Refused at first; then a proxy to the real database starts on that port.
  const proxy = net.createServer((socket) => {
    const upstream = net.connect(Number(target.port || 5432), target.hostname);
    socket.on("error", () => upstream.destroy());
    upstream.on("error", () => socket.destroy());
    socket.pipe(upstream).pipe(socket);
  });
  setTimeout(() => proxy.listen(port, "127.0.0.1"), 300);

  try {
    expect((await pool.query("SELECT 1 AS one")).rows).toEqual([{ one: 1 }]);
  } finally {
    await pool.end();
    await new Promise((resolve) => proxy.close(resolve));
  }
});

it("gives up with the original error when the database stays down", async () => {
  const pool = new RetryingPool({ host: "127.0.0.1", port: await freePort() }, [10, 10]);
  await expect(pool.query("SELECT 1")).rejects.toMatchObject({ code: "ECONNREFUSED" });
  await pool.end();
});
