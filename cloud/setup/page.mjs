import { randomBytes } from "node:crypto";

const copy = {
  en: {
    invite: (company) =>
      `Connect a model for ${company}. This link is valid for 30 minutes. Don’t send the key in chat.`,
    open: "Enter key",
    title: "Connect a model",
    instructions: (provider) =>
      `Paste your ${provider} key. We’ll send one short request to check it. Your provider may charge for this request.`,
    label: "API key",
    save: "Check and save",
    checking: "Checking key…",
    saved: "Key saved. You can close this window.",
    failed:
      "We couldn’t verify the key. Check the key and your balance with the provider, then try again.",
    denied:
      "This link is unavailable. Open it from your private chat with the bot or request a new link.",
    confirmation: "Key saved. Your model is connected.",
  },
  ru: {
    invite: (company) =>
      `Подключите модель для компании «${company}». Ссылка действует 30 минут. Не отправляйте ключ в чат.`,
    open: "Ввести ключ",
    title: "Подключить модель",
    instructions: (provider) =>
      `Вставьте ключ от ${provider}. Для проверки мы отправим один короткий запрос. Поставщик может взять за него плату.`,
    label: "Ключ API",
    save: "Проверить и сохранить",
    checking: "Проверяем ключ…",
    saved: "Ключ сохранён. Можно закрыть окно.",
    failed: "Не удалось проверить ключ. Проверьте ключ и баланс у поставщика и попробуйте ещё раз.",
    denied: "Ссылка недоступна. Откройте её из личного чата с ботом или запросите новую.",
    confirmation: "Ключ сохранён. Модель подключена.",
  },
};

export function invitation(company, language, url) {
  const text = copy[language];
  return {
    text: text.invite(company),
    reply_markup: { inline_keyboard: [[{ text: text.open, web_app: { url } }]] },
  };
}
export function confirmation(language) {
  return { text: copy[language].confirmation };
}
export function form(company, provider, language) {
  return {
    status: 200,
    type: "application/json",
    body: JSON.stringify({ company, instructions: copy[language].instructions(provider) }),
  };
}

async function start(text) {
  const data = new URLSearchParams(location.hash.slice(1)).get("tgWebAppData");
  history.replaceState(null, "", location.pathname);
  const get = document.getElementById.bind(document);
  const input = get("key"),
    button = get("save"),
    status = get("status"),
    panel = get("panel");
  function reset() {
    input.value = "";
    panel.hidden = true;
  }
  reset();
  window.addEventListener("pagehide", reset);
  const post = (key) =>
    fetch(location.pathname, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ data, key }),
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
    });
  try {
    const reply = data ? await post() : null;
    if (!reply?.ok) {
      status.textContent = text.denied;
      return;
    }
    const info = await reply.json();
    get("company").textContent = "1ma · " + info.company;
    get("instructions").textContent = info.instructions;
    panel.hidden = false;
    button.addEventListener("click", async () => {
      if (!input.value.trim() || button.disabled) return;
      button.disabled = true;
      input.disabled = true;
      status.textContent = text.checking;
      try {
        const pending = post(input.value.trim());
        input.value = "";
        const response = await pending;
        const outcome = response.ok ? await response.text() : "denied";
        if (outcome === "saved" || outcome === "denied") {
          reset();
          status.textContent = text[outcome];
          return;
        }
      } catch {}
      input.value = "";
      input.disabled = false;
      button.disabled = false;
      status.textContent = text.failed;
    });
  } catch {
    reset();
    status.textContent = text.denied;
  }
}

export function page(language) {
  const t = copy[language];
  const nonce = randomBytes(24).toString("base64");
  return {
    status: 200,
    type: "text/html; charset=utf-8",
    headers: {
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors https://web.telegram.org https://*.web.telegram.org`,
      "referrer-policy": "no-referrer",
      "strict-transport-security": "max-age=31536000",
    },
    body: `<!doctype html><html lang="${language}"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>1ma</title>
<style nonce="${nonce}">
:root{color-scheme:light dark;--radius-md:8px;--foreground:light-dark(#171717,#fafafa);--background:light-dark(white,#171717);--border:light-dark(#888,#999)}
body{font:15px/1.45 system-ui;color:var(--foreground);background:var(--background);margin:0 auto;padding:18px;max-width:28rem}
h1{font-size:20px;margin:0}small{opacity:.8}
input,button{box-sizing:border-box;display:block;width:100%;font:inherit;font-size:16px;padding:11px;border-radius:var(--radius-md)}
input{border:1px solid var(--border);margin:5px 0 16px}
button{color:var(--background);background:var(--foreground);font-weight:600;border:0}
button:disabled{opacity:.6}
</style><main><small id="company"></small><div hidden id="panel"><h1>${t.title}</h1>
<p id="instructions"></p><label for="key">${t.label}</label>
<input id="key" type="password" maxlength="512" autocomplete="off" autocapitalize="off" spellcheck="false">
<button id="save" type="button">${t.save}</button></div><p role="status" id="status"></p></main>
<script nonce="${nonce}">(${start.toString()})(${JSON.stringify(t)})</script></html>`,
  };
}
