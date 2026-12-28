// The browser's match pattern covers exactly one scheme and host, including all ports.
(function (root) {
  "use strict";
  function scope(address) {
    let url;
    try { url = new URL(address); } catch { return null; }
    if (!["http:", "https:"].includes(url.protocol) || !url.hostname ||
        ["www.youtube.com", "127.0.0.1"].includes(url.hostname)) return null;
    const host = url.protocol + "//" + url.hostname;
    return { id: "site-" + url.protocol.slice(0, -1) + "-" + url.hostname, host, pattern: host + "/*" };
  }

  async function registered(site) {
    const scripts = await chrome.scripting.getRegisteredContentScripts({ ids: [site.id] });
    return scripts.some(s => s.matches.length === 1 && s.matches[0] === site.pattern);
  }

  async function allowed(site) {
    return !!site && await registered(site) && chrome.permissions.contains({ origins: [site.pattern] });
  }

  async function detach(site) {
    if (await registered(site)) await chrome.scripting.unregisterContentScripts({ ids: [site.id] });
    const tabs = await chrome.tabs.query({});
    await Promise.allSettled(tabs.filter(t => t.id).map(t =>
      chrome.tabs.sendMessage(t.id, {type: "detachSite", pattern: site.pattern})));
  }

  async function reconcile() {
    const scripts = await chrome.scripting.getRegisteredContentScripts();
    for (const {id, matches} of scripts) {
      if (!id.startsWith("site-")) continue;
      const site = scope(matches[0]);
      if (site && !(await allowed(site))) await detach(site);
    }
  }

  async function enable(site, tabId) {
    if (!await chrome.permissions.request({ origins: [site.pattern] })) return "Site access declined.";
    const shared = chrome.runtime.getManifest().content_scripts.find(item => item.js.includes("content.js")).js;
    const js = ["lib/sites.js", "lib/html5.js", ...shared];
    if (!await registered(site)) {
      try {
        await chrome.scripting.registerContentScripts([{
          id: site.id, matches: [site.pattern], js, runAt: "document_idle", persistAcrossSessions: true
        }]);
      } catch (problem) {
        if (!await registered(site)) await chrome.permissions.remove({ origins: [site.pattern] });
        throw problem;
      }
    }
    const current = await chrome.tabs.get(tabId);
    if (scope(current.url)?.id === site.id) {
      try {
        await chrome.scripting.executeScript({ target: {tabId}, files: js });
        return "Enabled. Press Dub this on the video.";
      } catch { /* A restricted page or a navigation may prevent immediate attachment. */ }
    }
    return "Enabled. Reload the video page to start.";
  }

  async function disable(site) {
    await detach(site);
    await chrome.permissions.remove({ origins: [site.pattern] });
    return "Disabled on this site.";
  }

  const api = { scope, allowed, reconcile, enable, disable };
  if (typeof module !== "undefined") module.exports = api;
  else root.MimicastSites = api;
})(globalThis);
