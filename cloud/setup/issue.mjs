import { request } from "node:http";
export function issueKeyLink(user, language) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath: "/run/1ma-proxy/issue.sock",
        method: "POST",
        path: "/issue",
        agent: false,
        signal: AbortSignal.timeout(150000),
      },
      (res) => {
        res.resume();
        if (res.statusCode === 204) resolve();
        else reject(Error("Key link unavailable"));
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify({ user, language }));
  });
}
