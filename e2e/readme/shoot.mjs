// Takes the pictures of the README from a real 1ma server with the invented
// work of scene.mjs. Runs in GitHub Actions only (e2e/lib/README.md).
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { MAC_WINDOW_BUTTONS, macApp } from "../lib/mac-app.mjs";
import { Fleet, STUB_MODEL, requireEnv, waitFor } from "../lib/servers.mjs";
import { BOTS, DOCUMENT, MODEL, PROJECTS, PROVIDERS, TASKS } from "./scene.mjs";

const root = path.join(requireEnv("E2E_ROOT"), "readme");
const out = path.join(root, "pictures");
mkdirSync(out, { recursive: true });
const { chromium } = createRequire(path.join(requireEnv("E2E_PLAYWRIGHT_DIR"), "noop.js"))(
  "playwright",
);

const fleet = new Fleet({ root, packageDir: requireEnv("README_SERVER_DIR") });
const server = fleet.add("scene", { env: { BB_SKIP_ONBOARDING: "1" } });
const rpc = (method, input) => server.rpc("1ma-bots", method, input);
const ids = {};
const threads = {};
const projects = {};
const environments = {};

const providerOf = (name) => `acp-${name}`;
const folderOf = (project) => path.join(root, "projects", project);
const events = (threadId, type) =>
  server.api("GET", `/threads/${threadId}/events?types=${type}&limit=20`);

async function seed() {
  // Tasks that stay at work would otherwise take every place on a small runner.
  server.bb(["concurrency-limit", "host", await server.hostId(), "20"]);
  server.configurePlugin(
    "provider-acp",
    "customAgents",
    JSON.stringify(
      Object.keys(PROVIDERS).map((id) => ({
        id,
        displayName: id,
        command: process.execPath,
        args: [path.join(import.meta.dirname, "agent.mjs")],
      })),
    ),
  );
  for (const name of PROJECTS) {
    projects[name] = await server.createProject(name, folderOf(name));
    // The marked-up contract is a document here, not a change to the code.
    appendFileSync(path.join(folderOf(name), ".git/info/exclude"), "*.html\n");
  }
  for (const { key, ...bot } of BOTS) ids[key] = (await rpc("bots.v1.create", bot)).id;
  for (const [key, task] of Object.entries(TASKS)) {
    const request = {
      projectId: projects[task.project],
      providerId: providerOf(task.provider),
      model: STUB_MODEL,
      // A second task in the same folder starts without a "Provisioned" line.
      environment: environments[task.project]
        ? { type: "reuse", environmentId: environments[task.project] }
        : {
            type: "host",
            hostId: await server.hostId(),
            workspace: { type: "unmanaged", path: null },
          },
      ...(task.parent === undefined
        ? {}
        : { parentThreadId: threads[task.parent], parentNotifications: "off" }),
      ...(task.ask === undefined ? {} : { permissionMode: "accept-edits" }),
      input: [{ type: "text", text: task.task, mentions: [] }],
    };
    if (task.bot !== undefined) {
      threads[key] = (
        await rpc("bots.v1.startThread", { botId: ids[task.bot], request })
      ).threadId;
    } else {
      threads[key] = (await server.api("POST", "/threads", { ...request, origin: "app" })).id;
    }
    if (task.hold !== true && task.ask === undefined)
      await waitFor(
        `${key} to finish`,
        120_000,
        async () => (await events(threads[key], "turn/completed")).length > 0,
      );
    await server.api("PATCH", `/threads/${threads[key]}`, { title: task.title });
    environments[task.project] ??= (
      await server.api("GET", `/threads/${threads[key]}`)
    ).environmentId;
  }
}

async function setPreference(name, value) {
  const current = (await server.api("GET", "/preferences/ui")).preferences?.[name];
  await server.api("PUT", `/preferences/ui/${name}`, {
    expectedRevision: current?.revision ?? 0,
    value,
  });
}

// The page shows the agents under the names they have in 1ma, not as the
// offline stand-ins that play them here.
const disguise = (text) =>
  Object.entries(PROVIDERS).reduce(
    (current, [name, real]) => current.replaceAll(`"${providerOf(name)}"`, `"${real}"`),
    text.replaceAll(`"${STUB_MODEL}"`, `"${MODEL.id}"`),
  );

// Nobody is signed in to Claude on the runner, so its list of models is empty.
function answer(url, text) {
  const body = disguise(text);
  if (!url.includes("/system/execution-options")) return body;
  return JSON.stringify({ ...JSON.parse(body), models: [MODEL], modelLoadError: null });
}

async function open(browser, { inMacApp = false, ...options }, threadId, projectId) {
  const context = await browser.newContext({
    colorScheme: "dark",
    deviceScaleFactor: 2,
    locale: "en-US",
    ...options,
  });
  if (inMacApp) await context.addInitScript(macApp, MAC_WINDOW_BUTTONS);
  const page = await context.newPage();
  page.on("pageerror", (error) => console.log("pageerror", error.message));
  await page.route("**/api/v1/**", async (route) => {
    const response = await route.fetch().catch(() => null);
    if (response === null) return route.abort();
    const type = response.headers()["content-type"] ?? "";
    if (!type.includes("json")) return route.fulfill({ response });
    return route.fulfill({ response, body: answer(route.request().url(), await response.text()) });
  });
  // The runner's own editors would show up as a button of the page.
  await page.route("**/workspace-open-targets*", (route) =>
    route.fulfill({ json: { targets: [] }, headers: { "access-control-allow-origin": "*" } }),
  );
  await page.goto(`${server.url}/projects/${projectId}/threads/${threadId}`);
  await page
    .getByRole("button", { name: "Skip setup" })
    .click({ timeout: 5_000 })
    .catch(() => {});
  return { context, page };
}

async function shoot(page, name) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(1_500);
  await page.screenshot({ path: path.join(out, `${name}.png`) });
  writeFileSync(path.join(out, `${name}.html`), await page.content());
}

await fleet.startAll();
try {
  await waitFor("Bots running", 120_000, async () => {
    const { plugins } = await server.api("GET", "/plugins");
    return plugins.some((plugin) => plugin.id === "1ma-bots" && plugin.status === "running");
  });
  await seed();
  await setPreference("sidebar.threadListProvider", "1ma-sidebar/thread-list");
  server.bb(["1ma-sidebar", "prefs", "set", "organizationMode", "project"]);
  const providers = await server.api("GET", "/system/providers").catch((error) => error.message);
  writeFileSync(path.join(out, "providers.json"), JSON.stringify(providers, null, 1));

  await server.api("POST", `/threads/${threads.agreement}/read`);

  const browser = await chromium.launch();
  const legal = await open(
    browser,
    { inMacApp: true, viewport: { width: 1180, height: 738 } },
    threads.agreement,
    projects.Procurement,
  );
  await legal.page.getByText("The redline is ready").first().waitFor({ timeout: 60_000 });
  await shoot(legal.page, "desktop-chat");
  await legal.page
    .getByText(DOCUMENT, { exact: false })
    .last()
    .click({ timeout: 10_000 })
    .catch((error) => console.log("document", error.message));
  await legal.page.waitForTimeout(3_000);
  await shoot(legal.page, "desktop-document");
  await legal.context.close();

  const phone = await open(
    browser,
    // Without the phone's own status bar and home bar, which the picture adds.
    { viewport: { width: 360, height: 704 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
    threads.invoices,
    projects.Procurement,
  );
  await phone.page.getByText("Three clients are late").first().waitFor({ timeout: 60_000 });
  await phone.page
    .getByRole("button", { name: /^(Allow|Approve)/ })
    .first()
    .waitFor({ timeout: 20_000 })
    .catch((error) => console.log("approval", error.message));
  await shoot(phone.page, "phone");
  await browser.close();
} finally {
  await fleet.stopAll();
}
