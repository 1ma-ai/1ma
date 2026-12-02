export default function observe(bb) {
  const starts = [];
  bb.experimental_hooks.on("message.dispatch", (ctx) => {
    if (
      ctx.thread.status === "pending" &&
      ctx.origin === "app" &&
      ctx.input.text.includes("mention-e2e-")
    ) {
      if (starts.length === 8) starts.shift();
      starts.push({
        threadId: ctx.thread.id,
        status: ctx.thread.status,
        submission: ctx.experimental_submission,
        mentions: ctx.input.blocks.flatMap((block) =>
          block.type === "text"
            ? block.mentions.flatMap(({ resource }) =>
                resource.kind === "plugin"
                  ? [{ pluginId: resource.pluginId, itemId: resource.itemId }]
                  : [],
              )
            : [],
        ),
      });
    }
    return { action: "proceed" };
  });
  bb.http.route("GET", "/starts", () => Response.json(starts));
}
