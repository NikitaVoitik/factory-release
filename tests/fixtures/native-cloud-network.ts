// Redirect only transport destinations in subprocess tests; production endpoints
// stay fixed. Native fetch/WebSocket and the CLI's auth/protocol run unchanged.
const origin = process.env.NATIVE_CLOUD_TEST_ORIGIN;

if (!origin) {
  throw new Error("Missing fixture origin");
}

const fetchOriginal = globalThis.fetch;

globalThis.fetch = (url, options) => {
  const source = new URL(url instanceof Request ? url.url : url);

  return fetchOriginal(`${origin}${source.pathname}${source.search}`, options);
};

const WebSocketOriginal = globalThis.WebSocket;

const websocketUrl = origin.replace("http:", "ws:");

globalThis.WebSocket = class extends WebSocketOriginal {
  constructor(_url: string | URL, protocols?: string | string[]) {
    super(websocketUrl, protocols);
  }
};
