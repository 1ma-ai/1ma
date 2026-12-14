import { experimental_BbHttpError } from "@get-bb/plugin-sdk";
import { describe, expect, it } from "vitest";
import { BotsError } from "../errors.js";
import { attachFiles, type Upload } from "./attach.js";
import type { InboundFile } from "./media.js";

const file = (name: string, mimeType: string): InboundFile => ({
  name,
  mimeType,
  bytes: new Uint8Array([1, 2]),
  voice: false,
});
const failing =
  (status: number): Upload =>
  async () => {
    throw new experimental_BbHttpError({
      status,
      code: null,
      message: `HTTP ${status}`,
      body: null,
    });
  };

describe("attachFiles", () => {
  it("gives an image a turn shows as an image and everything else as a file", async () => {
    const upload: Upload = async ({ name, mimeType }) =>
      mimeType.startsWith("image/")
        ? { type: "localImage", path: `up/${name}`, name, sizeBytes: 2 }
        : { type: "localFile", path: `up/${name}`, name, mimeType, sizeBytes: 2 };
    expect(
      await attachFiles(upload, [
        file("a.jpg", "image/jpeg"),
        file("b.heic", "image/heic"),
        file("c.pdf", "application/pdf"),
      ]),
    ).toEqual([
      { type: "localImage", path: "up/a.jpg" },
      {
        type: "localFile",
        path: "up/b.heic",
        name: "b.heic",
        mimeType: "application/octet-stream",
        sizeBytes: 2,
      },
      {
        type: "localFile",
        path: "up/c.pdf",
        name: "c.pdf",
        mimeType: "application/pdf",
        sizeBytes: 2,
      },
    ]);
  });

  it("ends the update when 1ma refuses a file, and leaves a busy server to the retry", async () => {
    for (const status of [400, 413])
      await expect(
        attachFiles(failing(status), [file("a.txt", "text/plain")]),
      ).rejects.toBeInstanceOf(BotsError);
    for (const status of [408, 429, 503]) {
      const error = await attachFiles(failing(status), [file("a.txt", "text/plain")]).catch(
        (caught: unknown) => caught,
      );
      expect(error).not.toBeInstanceOf(BotsError);
      expect(error).toMatchObject({ status });
    }
  });
});
