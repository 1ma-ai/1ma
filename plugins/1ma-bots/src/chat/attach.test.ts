import { experimental_BbHttpError } from "@get-bb/plugin-sdk";
import { describe, expect, it } from "vitest";
import { telegramAgentText } from "../../strings.js";
import { BotsError } from "../errors.js";
import {
  attachFiles as attachWith,
  reusedUploads,
  UPLOAD_REUSE_MS,
  type ChatFile,
  type Upload,
} from "./attach.js";

const file = (name: string, mimeType: string): ChatFile => ({
  name,
  mimeType,
  bytes: new Uint8Array([1, 2]),
});
const attachFiles = (upload: Upload, files: readonly ChatFile[]) =>
  attachWith(upload, files, telegramAgentText.fileRefused);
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

  it("uploads a file once while its update is tried again, and again once a try failed", async () => {
    let clock = 0;
    const uploads = reusedUploads(() => clock);
    const made: string[] = [];
    let outage = 1;
    const upload =
      (projectId: string): Upload =>
      async ({ name, mimeType }) => {
        if (outage-- > 0)
          throw new experimental_BbHttpError({
            status: 503,
            code: null,
            message: "HTTP 503",
            body: null,
          });
        made.push(`${projectId}/${name}`);
        return { type: "localFile", path: `up/${made.length}`, name, mimeType, sizeBytes: 2 };
      };
    // Each try fetches the file anew from Telegram.
    const fresh = () => [file("a.pdf", "application/pdf")];
    const attempt = (projectId: string) =>
      attachFiles(uploads(projectId, upload(projectId)), fresh());
    await expect(attempt("p1")).rejects.toMatchObject({ status: 503 });
    // The task would not start, try after try (a provider switched off).
    const tries = await Promise.all([attempt("p1"), attempt("p1")]);
    for (let n = 0; n < 50; n++) tries.push(await attempt("p1"));
    expect(made).toEqual(["p1/a.pdf"]);
    expect(new Set(tries.map((items) => JSON.stringify(items))).size).toBe(1);
    await attempt("p2");
    await attachFiles(uploads("p1", upload("p1")), [
      { ...file("a.pdf", "application/pdf"), bytes: new Uint8Array([9]) },
    ]);
    expect(made).toEqual(["p1/a.pdf", "p2/a.pdf", "p1/a.pdf"]);
    clock = UPLOAD_REUSE_MS;
    await attempt("p1");
    expect(made).toHaveLength(4);
  });
});
