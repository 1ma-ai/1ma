// Where macOS draws the window's buttons in 1ma's Mac app; a browser has none.
export const MAC_WINDOW_BUTTONS = { x: 17, y: 15, width: 60, height: 14 };

// What 1ma's Mac app hands its page, with two servers to switch between.
// `enterFullScreen()` in the page does what the green window button does.
export function macApp({ x, y }) {
  const nothing = () => () => {};
  let windowState = { isFullScreen: false };
  const windowListeners = new Set();
  window.enterFullScreen = () => {
    windowState = { isFullScreen: true };
    for (const tell of windowListeners) tell(windowState);
  };
  const info = {
    platform: "macos",
    version: "0.0.0",
    latestVersion: null,
    pendingVersion: null,
    updateAvailable: false,
    updateDownloaded: false,
    macosTrafficLightInset: x,
    macosTrafficLightTopInset: y,
  };
  const servers = [
    { id: "mac", name: "This Mac", kind: "local", active: false, status: "connected" },
    { id: "linux", name: "Linux", kind: "remote", active: true, status: "connected" },
  ];
  const known = {
    ...info,
    browser: new Proxy(
      {},
      { get: (_, name) => (String(name).startsWith("on") ? nothing : async () => []) },
    ),
    getInfo: async () => info,
    checkForUpdates: async () => info,
    getWindowState: async () => windowState,
    onWindowStateChange: (tell) => {
      windowListeners.add(tell);
      return () => windowListeners.delete(tell);
    },
    getServerChoices: async () => servers,
    listServerChoices: async () => servers,
    getServerList: async () => ({ servers, connectServersSkipReason: null }),
  };
  window.bbDesktop = known;
  for (const name of [
    "onAppCommand",
    "onChange",
    "onCloseWindowRequest",
    "onOpenNewTab",
    "onServerChoicesChange",
    "onServerListChange",
    "onZoomChange",
  ]) {
    known[name] = nothing;
  }
  for (const name of [
    "focusWindow",
    "selectServer",
    "setAttentionThreads",
    "setSplitNavigationEnabled",
    "setTheme",
  ]) {
    known[name] = () => {};
  }
}
