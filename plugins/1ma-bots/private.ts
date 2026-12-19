import type { BbPluginApi } from "@get-bb/plugin-sdk";
import botsPlugin from "./server.js";

export default function privateBots(bb: BbPluginApi) {
  botsPlugin(bb, Date.now, undefined, undefined, undefined, null, false);
}
