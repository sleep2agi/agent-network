// Only the Telegram API origin moves. Preserve the node's path, method,
// payload and AbortSignal. TLS still verifies the private loopback certificate.
globalThis.fetch = new Proxy(fetch, {
  apply(send, receiver, args) {
    const origin = "https://api.telegram.org/";
    if (typeof args[0] === "string" && args[0].startsWith(origin)) {
      args[0] = "https://127.0.0.1:9443/" + args[0].slice(origin.length);
    }
    return Reflect.apply(send, receiver, args);
  },
});
