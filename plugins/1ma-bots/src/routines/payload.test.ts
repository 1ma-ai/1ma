import { assert, expect, it, vi } from "vitest";
import { parseBody, scrub, scrubDecoded } from "./payload.js";

const FORM = "application/x-www-form-urlencoded";

it("keeps one array per repeated form field, including names inherited from Object", () => {
  const values = Array.from({ length: 100 }, (_, index) => String(index));
  const form = values.map((value) => `__proto__=${value}&constructor=&id=${value}`).join("&");
  using define = vi.spyOn(Object, "defineProperty");
  const body = parseBody(form, FORM);
  const arrays = define.mock.calls.filter(
    ([target, , descriptor]) => target === body && Array.isArray(descriptor.value),
  );

  assert(body !== null && typeof body === "object");
  expect(Object.getPrototypeOf(body)).toBe(Object.prototype);
  expect(Object.entries(body)).toStrictEqual([
    ["__proto__", values],
    ["constructor", values.map(() => "")],
    ["id", values],
  ]);
  expect(arrays.length).toBeLessThanOrEqual(3);
});

it("skips replacement on clean values but scrubs tokens revealed by form decoding", () => {
  const token = "hook-token";
  const encoded = "%68ook-token";
  const address = `https%3A%2F%2Fexample.invalid%2F${encoded}`;
  const form = `tag=clean&%5Baddress%5D=first&tag=${address}&${encoded}=last&tag=${encoded}`;
  using replace = vi.spyOn(RegExp.prototype, Symbol.replace);
  const body = scrubDecoded(parseBody(scrub(form, token), FORM), token);
  const cleanReplacements = replace.mock.calls.filter(([text]) => text === "clean");

  expect(body).toStrictEqual({ tag: ["clean", "[address]", "[address]"], "[address]": "last" });
  expect(cleanReplacements).toHaveLength(0);
});
