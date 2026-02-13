const $ = (id) => document.getElementById(id);

let cookiesCache = []; // all loaded cookies
let selected = new Set(); // selected cookie keys
let localStorageCache = [];


function logLine(s) {
  const el = $("log");
  el.textContent += (el.textContent ? "\n" : "") + s;
  el.scrollTop = el.scrollHeight;
}

function setCount(n) {
  $("countPill").textContent = `${n} cookies`;
}

function keyOf(c) {
  // unique-ish key
  return `${c.name}||${c.domain}||${c.path}`;
}

function formatFlags(c) {
  const flags = [];
  if (c.secure) flags.push("Secure");
  if (c.httpOnly) flags.push("HttpOnly");
  if (c.session) flags.push("Session");
  if (c.sameSite) flags.push(`SameSite:${c.sameSite}`);
  return flags;
}

function renderTable() {
  const q = $("search").value.trim().toLowerCase();
  const tbody = $("cookieTbody");

  const filtered = cookiesCache.filter(c => !q || c.name.toLowerCase().includes(q));

  setCount(filtered.length);

  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5" class="empty">ไม่พบ cookie ที่ตรงคำค้น</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered.map(c => {
    const k = keyOf(c);
    const isChecked = selected.has(k);
    const flags = formatFlags(c).map(f => `<span class="flag">${f}</span>`).join("");
    return `
      <tr>
        <td class="colCheck">
          <input type="checkbox" data-key="${k}" ${isChecked ? "checked" : ""} />
        </td>
        <td><strong>${escapeHtml(c.name)}</strong></td>
        <td>${escapeHtml(c.domain || "")}</td>
        <td>${escapeHtml(c.path || "")}</td>
        <td class="colFlags">${flags || `<span class="flag">-</span>`}</td>
      </tr>
    `;
  }).join("");

  // bind checkbox
  tbody.querySelectorAll('input[type="checkbox"][data-key]').forEach(chk => {
    chk.addEventListener("change", () => {
      const k = chk.getAttribute("data-key");
      if (chk.checked) selected.add(k);
      else selected.delete(k);
    });
  });
}

function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

async function send(action, payload) {
  return await chrome.runtime.sendMessage({ action, payload });
}

async function loadDefaults() {
  const { defaults } = await chrome.storage.sync.get(["defaults"]);
  if (!defaults) return;
  $("sourceUrl").value = defaults.sourceUrl || "";
  $("targetUrl").value = defaults.targetUrl || "";
}

async function saveDefaults() {
  await chrome.storage.sync.set({
    defaults: {
      sourceUrl: $("sourceUrl").value.trim(),
      targetUrl: $("targetUrl").value.trim()
    }
  });
}

$("useTabAsSource").addEventListener("click", async () => {
  const res = await send("GET_ACTIVE_TAB_URL", {});
  if (!res?.ok) return logLine(`❌ ${res?.message || "Cannot get active tab"}`);
  $("sourceUrl").value = res.url;
  logLine(`✅ Source = ${res.url}`);
  await saveDefaults();
});

$("loadCookies").addEventListener("click", async () => {
  $("log").textContent = "";
  cookiesCache = [];
  selected.clear();

  const sourceUrl = $("sourceUrl").value.trim();
  if (!sourceUrl) return logLine("❌ Please input Source URL");

  await saveDefaults();

  logLine(`⏳ Loading cookies from: ${sourceUrl}`);
  const res = await send("LIST_COOKIES", { url: sourceUrl });

  if (!res?.ok) {
    logLine(`❌ ${res?.message || "Load failed"}`);
    if (res?.details) logLine(`   details: ${res.details}`);
    renderTable();
    return;
  }

  cookiesCache = res.cookies || [];
  cookiesCache.sort((a, b) => a.name.localeCompare(b.name));
  cookiesCache.forEach(c => selected.add(keyOf(c))); // default select all
  logLine(`✅ Loaded ${cookiesCache.length} cookies`);
  renderTable();
});

$("loadLocalStorage").addEventListener("click", async () => {
  const sourceUrl = $("sourceUrl").value.trim();
  if (!sourceUrl) return logLine("❌ Please input Source URL");

  await saveDefaults();
  logLine(`⏳ Loading localStorage from: ${sourceUrl}`);

  const res = await send("LS_GET_ALL", { url: sourceUrl });
  if (!res?.ok) {
    logLine(`❌ ${res?.message || "Load localStorage failed"}`);
    if (res?.details) logLine(`   details: ${res.details}`);
    return;
  }

  localStorageCache = res.items || [];
  logLine(`✅ Loaded localStorage: ${localStorageCache.length} keys`);

  // (ออปชัน) โชว์ตัวอย่าง
  if (localStorageCache.length) {
    logLine(`   e.g. ${localStorageCache[0].key} = ${String(localStorageCache[0].value).slice(0, 60)}...`);
  }
});

$("transferLocalStorage").addEventListener("click", async () => {
  const targetUrl = $("targetUrl").value.trim();
  if (!targetUrl) return logLine("❌ Please input Target URL");
  if (!localStorageCache.length) return logLine("❌ No localStorage loaded (click Load LocalStorage first)");

  await saveDefaults();
  logLine(`⏳ Writing localStorage (${localStorageCache.length} keys) -> ${targetUrl}`);

  const res = await send("LS_SET_ALL", {
    url: targetUrl,
    items: localStorageCache,
    overwrite: true,     // เปลี่ยนเป็น false ถ้าอยากให้ข้าม key ที่มีอยู่แล้ว
    reload: true         // reload หน้า target หลังเขียนเสร็จ
  });

  if (!res?.ok) {
    logLine(`❌ ${res?.message || "Write localStorage failed"}`);
    if (res?.details) logLine(`   details: ${res.details}`);
    return;
  }

  logLine(`✅ Done. written=${res.written}, skipped=${res.skipped}`);
});

$("search").addEventListener("input", renderTable);

$("selectAll").addEventListener("click", () => {
  cookiesCache.forEach(c => selected.add(keyOf(c)));
  renderTable();
});

$("selectNone").addEventListener("click", () => {
  selected.clear();
  renderTable();
});

$("transferSelected").addEventListener("click", async () => {
  const targetUrl = $("targetUrl").value.trim();
  if (!targetUrl) return logLine("❌ Please input Target URL");
  if (cookiesCache.length === 0) return logLine("❌ No cookies loaded");
  if (selected.size === 0) return logLine("❌ No cookies selected");

  await saveDefaults();

  const pick = cookiesCache.filter(c => selected.has(keyOf(c)));
  logLine(`⏳ Transferring ${pick.length} cookies -> ${targetUrl}`);

  const res = await send("TRANSFER_COOKIES", {
    targetUrl,
    cookies: pick
  });

  if (!res?.ok) {
    logLine(`❌ ${res?.message || "Transfer failed"}`);
    if (res?.details) logLine(`   details: ${res.details}`);
    return;
  }

  logLine(`✅ Done. success=${res.successCount}, failed=${res.failCount}`);
  if (res.failures?.length) {
    logLine("---- Failures ----");
    res.failures.slice(0, 30).forEach(f => logLine(`- ${f.name}: ${f.error}`));
    if (res.failures.length > 30) logLine(`...and ${res.failures.length - 30} more`);
  }
});

$("clearLog").addEventListener("click", () => {
  $("log").textContent = "";
});

loadDefaults().then(() => renderTable());
