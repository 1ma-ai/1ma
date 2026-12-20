export async function query(
  { url, token }: { url: string; token: string },
  payload: unknown,
  signal: AbortSignal,
  send = fetch,
): Promise<unknown> {
  if (url !== "http://127.0.0.1:18442" || !token) throw Error();
  const response = await send(url + "/v1", {
    method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify(payload),
    redirect: "error",
    signal,
  });
  if (!response.ok || !response.body) throw Error();
  const reader = response.body.getReader();
  const bytes = new Uint8Array(32768);
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.length > bytes.length) {
      await reader.cancel();
      throw Error();
    }
    bytes.set(value, size);
    size += value.length;
  }
  return JSON.parse(new TextDecoder().decode(bytes.subarray(0, size)));
}
