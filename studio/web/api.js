// Talks to the studio's own server. The token comes from the link it printed.
(function (root) {
  "use strict";
  const token = decodeURIComponent(location.hash.slice(1)) || sessionStorage.getItem("studio") || "";
  if (token) sessionStorage.setItem("studio", token);
  history.replaceState(null, "", location.pathname);

  async function call(path, body, { signal, keepalive } = {}) {
    const binary = body instanceof Float32Array || body instanceof Blob;
    const reply = await fetch(path, {
      method: body === undefined ? "GET" : "POST", signal, keepalive,
      headers: { "X-Studio-Token": token, ...(body !== undefined && { "Content-Type": binary ? "application/octet-stream" : "application/json" }) },
      ...(body !== undefined && { body: binary ? body : JSON.stringify(body) }),
    }).catch((error) => {
      if (error.name === "AbortError") throw error;
      throw Object.assign(new Error("The studio's server has stopped. Start it again."), { status: 0 });
    });
    const json = reply.headers.get("Content-Type")?.startsWith("application/json");
    if (!reply.ok) throw Object.assign(new Error((json && (await reply.json()).error) || "The studio couldn't do that."), { status: reply.status });
    return json ? reply.json() : reply.arrayBuffer();
  }

  root.StudioApi = { call };
})(globalThis);
