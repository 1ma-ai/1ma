import { expect, it } from "vitest";
import { NATIVE_SELECT_CLASS } from "./field.js";

it("keeps a native select inside a narrow page when an option is long", () => {
  expect(NATIVE_SELECT_CLASS.split(" ")).toContain("max-w-full");
});
