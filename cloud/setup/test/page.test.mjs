import test from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { setImmediate as tick } from "node:timers/promises";
import { page, form, invitation } from "../page.mjs";
import { provision } from "../../proxy/provision.mjs";

test("opaque DNS record and separate VM-scoped keys", () => {
  const host = "a".repeat(32) + ".setup.example";
  const input = {
    host,
    bot: "42:fixture",
    company: "Lipa",
    policy: { provider: "Example", context: 8192 },
  };
  const first = provision(input);
  assert.equal(first.config.host, host);
  assert.notEqual(first.worker.key, provision(input).worker.key);
  assert.deepEqual(Object.keys(first.worker).toSorted(), ["key", "limit", "model", "port"]);
  for (const name of ["*.example", "human.example", host + "\nX=yes"])
    assert.throws(() => provision({ ...input, host: name }));
});

function openPage(
  lang,
  respond,
  hash = "#tgWebAppData=" + encodeURIComponent("query_id=a&hash=b"),
) {
  const { body, headers } = page(lang);
  assert.ok(headers["content-security-policy"].includes("default-src 'none'"));
  const elements = {
    status: { textContent: body.match(/<p role="status" id="status">(.*?)<\/p>/su)[1] },
    save: {
      addEventListener: (name, fn) => {
        events[name] = fn;
      },
    },
  };
  const events = {};
  const sent = [];
  let replaced;
  const running = runInNewContext(body.match(/<script [^>]+>(.*)<\/script>/su)[1], {
    URLSearchParams,
    location: {
      hash,
      pathname: "/setup/fixture",
    },
    history: {
      replaceState: (_a, _b, path) => {
        replaced = path;
      },
    },
    document: { getElementById: (id) => (elements[id] ??= {}) },
    window: {
      addEventListener: (name, fn) => {
        events[name] = fn;
      },
    },
    fetch: async (path, options) => {
      sent.push({ path, options });
      await tick();
      return respond(sent.length);
    },
  });
  return { running, elements, sent, events, path: () => replaced };
}

for (const lang of ["en", "ru"]) {
  test("Telegram " + lang + " shows denial only after the link check fails", async () => {
    const denied = lang === "ru" ? "Ссылка недоступна." : "This link is unavailable.";
    const cases = [
      [() => new Response(null, { status: 404 })],
      [
        () => {
          throw Error("offline");
        },
      ],
      [undefined, ""],
    ];
    await Promise.all(
      cases.map(async ([respond, hash]) => {
        const { running, elements, sent } = openPage(lang, respond, hash);
        if (hash !== "") assert.equal(elements.status.textContent, "");
        await running;
        assert.equal(sent.length, hash === "" ? 0 : 1);
        assert.ok(elements.panel.hidden);
        assert.ok(elements.status.textContent.startsWith(denied));
      }),
    );
  });

  test(
    "Telegram " + lang + " hides the form until verified and clears the key before the reply",
    async () => {
      const url = "https://setup.example/setup/fixture";
      assert.equal(
        invitation("Lipa", lang, url).reply_markup.inline_keyboard[0][0].web_app.url,
        url,
      );
      const secret = "fixture-private-key";
      let result = "failed";
      const { running, elements, events, sent, path } = openPage(lang, (n) =>
        n === 1 ? new Response(form("Lipa", "Example", lang).body) : new Response(result),
      );
      assert.equal(elements.status.textContent, "");
      assert.ok(elements.panel.hidden);
      await running;
      assert.equal(path(), "/setup/fixture");
      assert.equal(elements.status.textContent, "");
      assert.ok(!elements.panel.hidden);
      assert.ok(elements.instructions.textContent.includes("Example"));
      elements.key.value = secret;
      const pending = events.click();
      assert.equal(elements.key.value, "");
      assert.ok(elements.save.disabled);
      await pending;
      assert.ok(elements.status.textContent.includes(lang === "ru" ? "баланс" : "balance"));
      assert.equal(sent[1].path, path());
      assert.equal(sent[1].options.method, "POST");
      assert.deepEqual(JSON.parse(sent[1].options.body), {
        data: "query_id=a&hash=b",
        key: secret,
      });
      result = "saved";
      elements.key.value = secret;
      await events.click();
      assert.ok(elements.panel.hidden);
      assert.ok(!JSON.stringify(elements).includes(secret));
      elements.key.value = secret;
      events.pagehide();
      assert.equal(elements.key.value, "");
    },
  );
}
