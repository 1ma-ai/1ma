import assert from "node:assert/strict";

// A one-page PDF. The answer occurs only in the file, never in the caption.
function invoice() {
  const stream = "BT /F1 14 Tf 40 200 Td (Invoice total 753) Tj ET\n";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    "<< /Length " + stream.length + " >>\nstream\n" + stream + "endstream",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const xref = ["0000000000 65535 f "];
  for (const object of objects) {
    xref.push(String(pdf.length).padStart(10, "0") + " 00000 n ");
    pdf += xref.length - 1 + " 0 obj\n" + object + "\nendobj\n";
  }
  const trailer = "\ntrailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n";
  return Buffer.from(pdf + "xref\n0 6\n" + xref.join("\n") + trailer + pdf.length + "\n%%EOF\n");
}

export function mediaReply({ messages, tools }) {
  const history = JSON.stringify(messages);
  if (!/PHOTO_TURN|INVOICE_TURN|PLAIN_TURN/u.test(history)) return;
  for (const message of messages) {
    if (Array.isArray(message.content))
      assert.ok(message.content.every((part) => part.type === "text"));
  }
  if (history.includes("PLAIN_TURN"))
    return history.includes("PHOTO_TURN") && history.includes("INVOICE_TURN")
      ? "History retained"
      : "Missing history";
  if (!history.includes("INVOICE_TURN"))
    return history.includes("does not support image input") ? "Photo received" : "Photo missing";
  const result = messages.find((m) => m.role === "tool" && m.tool_call_id === "call_invoice");
  if (result)
    return JSON.stringify(result.content).includes("Invoice total 753")
      ? "Total is 753"
      : "Invoice unreadable";
  const path = history.match(/\/bridge\/attachments\/invoice\.pdf/u)?.[0];
  if (!path || !tools?.some((tool) => tool.function.name === "shell")) return "Invoice unreadable";
  return {
    role: "assistant",
    content: null,
    tool_calls: [
      {
        id: "call_invoice",
        type: "function",
        function: {
          name: "shell",
          arguments: JSON.stringify({ command: "pdftotext " + path + " -" }),
        },
      },
    ],
  };
}

export async function mediaTurns(telegram, owner, until) {
  const wait = (label, answers) =>
    until(
      label,
      () =>
        telegram
          .sent()
          .find(({ params }) => params.chat_id === owner.id && answers.includes(params.text))
          ?.params.text,
      45000,
    ).catch(() => "No answer");
  const photo = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  telegram.sendFiles(
    owner,
    {
      caption: "PHOTO_TURN What does this show?",
      photo: [{ file_id: "photo", width: 1, height: 1, file_size: photo.length }],
    },
    { photo },
  );
  const first = await wait("photo", ["Photo received", "Photo missing"]);
  telegram.sendFiles(
    owner,
    {
      caption: "INVOICE_TURN What is the total?",
      document: { file_id: "invoice", file_name: "invoice.pdf", mime_type: "application/pdf" },
    },
    { invoice: invoice() },
  );
  const second = await wait("invoice", ["Total is 753", "Invoice unreadable"]);
  telegram.send(owner, "PLAIN_TURN Do you remember both?");
  const third = await wait("follow-up", ["History retained", "Missing history"]);
  assert.deepEqual([first, second, third], ["Photo received", "Total is 753", "History retained"]);
  console.log("Telegram photo, PDF text extraction and follow-up succeeded in one conversation");
}
