import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { Server, STUB_MODEL, STUB_PROVIDER, waitFor } from "../../e2e/lib/servers.mjs";

export async function exerciseTask(base, root, packageDir, tools) {
  const { chromium } = createRequire(path.join(tools, "package.json"))("playwright");
  const server = new Server({
    name: "private",
    root,
    packageDir,
    port: Number(new URL(base).port),
  });
  mkdirSync(server.home, { recursive: true });
  await waitFor("connected machine", 60000, () => server.hostId());
  server.configurePlugin("bb-guide", "pluginAuthoring", "false");
  server.configurePlugin("bb-guide", "submitPlugin", "false");
  server.registerStubAgent(path.join(root, "agent.jsonl"));
  const project = await server.createProject("Pilot", path.join(root, "project"));
  const bot = await server.rpc("1ma-bots", "bots.v1.create", { name: "Pilot bot" });
  const conversation = await server.rpc("1ma-bots", "bots.v1.startThread", {
    botId: bot.id,
    request: {
      projectId: project,
      providerId: STUB_PROVIDER,
      model: STUB_MODEL,
      environment: { type: "project-default" },
      input: [{ type: "text", text: "[stub:reply Private bot passed]", mentions: [] }],
    },
  });
  await waitFor(
    "offline bot",
    90000,
    async () =>
      (
        await server.api(
          "GET",
          `/threads/${conversation.threadId}/events?types=turn/completed&limit=10`,
        )
      ).length > 0,
  );
  const task = server.bbJson([
    "task",
    "spawn",
    "--project",
    project,
    "--provider",
    STUB_PROVIDER,
    "--model",
    STUB_MODEL,
    "--title",
    "Private smoke",
    "--prompt",
    "[stub:reply Private turn passed]",
  ]);
  assert.ok(task.id);
  await waitFor(
    "offline test agent",
    90000,
    async () =>
      (await server.api("GET", `/threads/${task.id}/events?types=turn/completed&limit=10`)).length >
      0,
  );
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const external = new Set();
    const note = (raw) => {
      const url = new URL(raw);
      if (
        ["http:", "https:", "ws:", "wss:"].includes(url.protocol) &&
        url.host !== new URL(base).host
      )
        external.add(url.origin);
    };
    page.on("request", (request) => note(request.url()));
    page.on("websocket", (socket) => note(socket.url()));
    page.on("pageerror", (error) => console.error(error.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") console.error(msg.text().slice(0, 200));
    });
    page.on("response", (response) => {
      if (response.status() >= 400)
        console.log(response.status(), new URL(response.url()).pathname);
    });
    await page.goto(base);
    const advance = async (step, button = "Continue") => {
      await page.getByRole("heading", { name: step, exact: true }).waitFor();
      await page.getByRole("button", { name: button, exact: true }).click();
    };
    await advance("Connect a coding agent");
    await advance("Add your projects", /^(Continue|Import [0-9]+ projects?)$/u);
    await advance("Make 1ma yours");
    await advance("Use 1ma away from this computer", "Start using 1ma");
    await waitFor("saved first-run settings", 30000, async () =>
      Boolean((await server.api("GET", "/system/config")).generalSettings.onboardingCompletedAt),
    );
    await page.goto(`${base}/projects/${project}/threads/${task.id}`);
    await page
      .getByText("Private turn passed", { exact: true })
      .first()
      .waitFor({ timeout: 30000 })
      .catch(async (error) => {
        console.error(page.url(), (await page.locator("body").innerText()).slice(0, 1200));
        throw error;
      });
    await page.goto(`${base}/projects/${project}/threads/${conversation.threadId}`);
    await page.getByText("Private bot passed", { exact: true }).first().waitFor();
    assert.deepEqual([...external], []);
    console.log("Chromium rendered the offline agent response without external requests");
  } finally {
    await browser.close();
  }
}
