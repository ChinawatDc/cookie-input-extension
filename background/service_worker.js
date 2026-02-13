// background/service_worker.js
// MV3 Service Worker: Cookies + localStorage transfer (via scripting injection)

function err(message, details) {
  return { ok: false, message, details };
}
function ok(data) {
  return { ok: true, ...data };
}

function parseUrl(url) {
  try {
    const u = new URL(url);
    if (!u.protocol.startsWith("http")) return null;
    return u;
  } catch {
    return null;
  }
}

// ------------------------------
// Tabs / Scripting helpers
// ------------------------------
async function getActiveTabOrigin() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url) return null;
  const u = parseUrl(tab.url);
  return u ? u.origin : null;
}

async function ensureTab(origin) {
  // Reuse tab that matches origin/*
  const pattern =
    origin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "/*";

  const tabs = await chrome.tabs.query({ url: pattern }).catch(() => []);
  if (tabs && tabs.length) return tabs[0].id;

  const tab = await chrome.tabs.create({ url: origin, active: false });
  return tab.id;
}

async function waitTabComplete(tabId, timeoutMs = 12000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === "complete") return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

async function execInTab(tabId, func, args = []) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func,
    args
  });
  return results?.[0]?.result;
}

// ------------------------------
// Injected functions (run inside the page)
// ------------------------------
function LS_READ_ALL() {
  const items = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    items.push({ key: k, value: localStorage.getItem(k) });
  }
  return items;
}

function LS_WRITE_ALL(payload) {
  const { items, overwrite } = payload || {};
  let written = 0;
  let skipped = 0;

  for (const it of items || []) {
    if (!it || typeof it.key !== "string") continue;

    const exists = localStorage.getItem(it.key) !== null;
    if (!overwrite && exists) {
      skipped++;
      continue;
    }

    localStorage.setItem(it.key, String(it.value ?? ""));
    written++;
  }

  return { written, skipped };
}

// ------------------------------
// Cookies helpers
// ------------------------------
function toSetDetails(targetOrigin, cookie) {
  const url = targetOrigin + (cookie.path || "/");

  const details = {
    url,
    name: cookie.name,
    value: cookie.value,
    path: cookie.path || "/",
    secure: !!cookie.secure,
    httpOnly: !!cookie.httpOnly
  };

  // sameSite can be "no_restriction" | "lax" | "strict"
  if (cookie.sameSite) details.sameSite = cookie.sameSite;

  // session cookie -> no expirationDate
  if (!cookie.session && typeof cookie.expirationDate === "number") {
    details.expirationDate = cookie.expirationDate;
  }

  // NOTE: do not set domain -> hostOnly on target
  return details;
}

// ------------------------------
// Message Router
// ------------------------------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    const { action, payload } = msg || {};

    // --- Debug-friendly: show action in console ---
    // (ดูได้ที่ chrome://extensions -> Service worker -> Inspect)
    // console.log("[SW] action:", action, payload);

    // =======================
    // Utility
    // =======================
    if (action === "GET_ACTIVE_TAB_URL") {
      try {
        const origin = await getActiveTabOrigin();
        if (!origin) return sendResponse(err("No active tab URL"));
        return sendResponse(ok({ url: origin }));
      } catch (e) {
        return sendResponse(err("Failed to get active tab URL", String(e?.message || e)));
      }
    }

    // =======================
    // Cookies
    // =======================
    if (action === "LIST_COOKIES") {
      const { url } = payload || {};
      const u = parseUrl(url);
      if (!u) return sendResponse(err("Invalid Source URL"));

      chrome.cookies.getAll({ domain: u.hostname }, (cookies) => {
        if (chrome.runtime.lastError) {
          return sendResponse(err("Failed to list cookies", chrome.runtime.lastError.message));
        }
        return sendResponse(ok({ cookies: cookies || [] }));
      });
      return; // async callback
    }

    if (action === "TRANSFER_COOKIES") {
      const { targetUrl, cookies } = payload || {};
      const tu = parseUrl(targetUrl);
      if (!tu) return sendResponse(err("Invalid Target URL"));
      if (!Array.isArray(cookies) || cookies.length === 0) return sendResponse(err("No cookies to transfer"));

      const targetOrigin = tu.origin;
      const failures = [];
      let successCount = 0;

      for (const c of cookies) {
        try {
          const details = toSetDetails(targetOrigin, c);

          const result = await new Promise((resolve, reject) => {
            chrome.cookies.set(details, (cookie) => {
              const le = chrome.runtime.lastError;
              if (le) return reject(new Error(le.message));
              resolve(cookie);
            });
          });

          if (result) successCount++;
          else failures.push({ name: c?.name, error: "Unknown set result" });
        } catch (e) {
          failures.push({ name: c?.name, error: String(e?.message || e) });
        }
      }

      return sendResponse(ok({
        successCount,
        failCount: failures.length,
        failures
      }));
    }

    // Optional single cookie ops (compatible)
    if (action === "SET_COOKIE") {
      const { url, name, value, path = "/", days = 7, secure = true, httpOnly = false } = payload || {};
      if (!name) return sendResponse(err("Cookie name is required"));

      const u = parseUrl(url);
      if (!u) return sendResponse(err("Invalid URL. Example: https://example.com"));

      const expirationDate = Math.floor(Date.now() / 1000) + Number(days) * 24 * 60 * 60;

      const cookieDetails = {
        url: u.origin + path,
        name,
        value: String(value ?? ""),
        path,
        secure,
        httpOnly,
        expirationDate
      };

      chrome.cookies.set(cookieDetails, (cookie) => {
        if (chrome.runtime.lastError) {
          return sendResponse(err("Failed to set cookie", chrome.runtime.lastError.message));
        }
        return sendResponse(ok({ message: "Cookie set", cookie }));
      });
      return;
    }

    if (action === "GET_COOKIE") {
      const { url, name } = payload || {};
      if (!name) return sendResponse(err("Cookie name is required"));

      const u = parseUrl(url);
      if (!u) return sendResponse(err("Invalid URL. Example: https://example.com"));

      chrome.cookies.get({ url: u.origin, name }, (cookie) => {
        if (chrome.runtime.lastError) {
          return sendResponse(err("Failed to get cookie", chrome.runtime.lastError.message));
        }
        return sendResponse(ok({ cookie: cookie || null, message: cookie ? "Found" : "Not found" }));
      });
      return;
    }

    if (action === "REMOVE_COOKIE") {
      const { url, name } = payload || {};
      if (!name) return sendResponse(err("Cookie name is required"));

      const u = parseUrl(url);
      if (!u) return sendResponse(err("Invalid URL. Example: https://example.com"));

      chrome.cookies.remove({ url: u.origin, name }, (details) => {
        if (chrome.runtime.lastError) {
          return sendResponse(err("Failed to remove cookie", chrome.runtime.lastError.message));
        }
        return sendResponse(ok({ message: details ? "Removed" : "Nothing to remove", details }));
      });
      return;
    }

    // =======================
    // localStorage (via scripting injection)
    // =======================
    if (action === "LS_GET_ALL") {
      const { url } = payload || {};
      const u = parseUrl(url);
      if (!u) return sendResponse(err("Invalid Source URL"));

      try {
        const tabId = await ensureTab(u.origin);
        const loaded = await waitTabComplete(tabId);
        if (!loaded) return sendResponse(err("Source tab load timeout"));

        const items = await execInTab(tabId, LS_READ_ALL, []);
        return sendResponse(ok({ items: items || [] }));
      } catch (e) {
        return sendResponse(err("Failed to read localStorage", String(e?.message || e)));
      }
    }

    if (action === "LS_SET_ALL") {
      const { url, items, overwrite = true, reload = false } = payload || {};
      const u = parseUrl(url);
      if (!u) return sendResponse(err("Invalid Target URL"));
      if (!Array.isArray(items)) return sendResponse(err("Items must be an array"));

      try {
        const tabId = await ensureTab(u.origin);
        const loaded = await waitTabComplete(tabId);
        if (!loaded) return sendResponse(err("Target tab load timeout"));

        const result = await execInTab(tabId, LS_WRITE_ALL, [{ items, overwrite }]);

        if (reload) await chrome.tabs.reload(tabId);

        return sendResponse(ok({
          written: result?.written ?? 0,
          skipped: result?.skipped ?? 0
        }));
      } catch (e) {
        return sendResponse(err("Failed to write localStorage", String(e?.message || e)));
      }
    }

    // =======================
    // Unknown
    // =======================
    return sendResponse(err("Unknown action", { action }));
  })();

  return true; // keep channel open for async sendResponse
});
