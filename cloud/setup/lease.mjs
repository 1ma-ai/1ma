import { connect } from "node:net";
import { get } from "node:https";
import { setInterval as interval } from "node:timers/promises";
import { lifetime } from "./links.mjs";

// A link is sent only after ACME has completed for the configured SNI.
function ready(host) {
  return new Promise((resolve) => {
    const request = get(
      {
        hostname: "127.0.0.1",
        servername: host,
        headers: { host },
        path: "/",
        agent: false,
        signal: AbortSignal.timeout(3000),
      },
      (response) => {
        response.resume();
        resolve(response.statusCode === 404);
      },
    );
    request.once("error", () => resolve(false));
  });
}

export async function lease(host, revoke) {
  const socket = connect("/run/1ma-gate.sock");
  const timer = setTimeout(() => socket.destroy(), lifetime * 1000);
  socket.once("close", () => {
    clearTimeout(timer);
    revoke();
  });
  socket.on("error", () => socket.destroy());
  try {
    await new Promise((resolve, reject) => {
      socket.once("data", resolve);
      socket.once("close", () => reject(Error("Route unavailable")));
    });
    const deadline = Date.now() + 120000;
    for await (const _ of interval(500)) {
      if (socket.destroyed || Date.now() >= deadline) break;
      if (await ready(host)) return () => socket.destroy();
    }
    throw Error("HTTPS unavailable");
  } catch (error) {
    socket.destroy();
    throw error;
  }
}
