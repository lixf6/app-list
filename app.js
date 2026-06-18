(() => {
  // app.ts
  var searchInput = document.getElementById("search");
  var refreshBtn = document.getElementById("refresh");
  var statusBar = document.getElementById("status");
  var appListEl = document.getElementById("app-list");
  var allApps = [];
  var SHELL_TIMEOUT_MS = 6e4;
  var DETAIL_TIMEOUT_MS = 15e3;
  function getDeviceId() {
    const fromUrl = new URLSearchParams(window.location.search).get("deviceId");
    if (fromUrl) return fromUrl;
    if (typeof $u !== "undefined" && $u.deviceId) return $u.deviceId;
    return null;
  }
  function apiUrl(path) {
    return `${location.protocol}//${location.host}${path}`;
  }
  async function apiRequest(path, init) {
    const res = await fetch(apiUrl(path), {
      ...init,
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        ...init?.headers
      }
    });
    const contentType = res.headers.get("content-type") ?? "";
    if (!contentType.includes("application/json")) {
      throw new Error("API \u672A\u5C31\u7EEA");
    }
    const json = await res.json();
    if (json.code !== 0) {
      throw new Error(json.message || "\u8BF7\u6C42\u5931\u8D25");
    }
    return json.data;
  }
  async function runShell(deviceId, command, timeoutMs = SHELL_TIMEOUT_MS) {
    try {
      const data = await apiRequest(
        `/api/v1/devices/${deviceId}/shell`,
        {
          method: "POST",
          body: JSON.stringify({ command, timeoutMs })
        }
      );
      if (typeof data === "string") return data;
      return data.output ?? "";
    } catch {
      const result = await $u.shell({ command, timeoutMs });
      return result.output;
    }
  }
  function parsePackageList(output) {
    const apps = /* @__PURE__ */ new Map();
    for (const line of output.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("package:")) continue;
      const app_id = trimmed.slice("package:".length).trim();
      if (!app_id || apps.has(app_id)) continue;
      apps.set(app_id, {
        app_id,
        name: app_id,
        version_name: null,
        version_code: null
      });
    }
    return [...apps.values()];
  }
  function mergeDumpsysInfo(target, output) {
    const versionName = output.match(/versionName=([^\s]+)/);
    if (versionName) target.version_name = versionName[1];
    const versionCode = output.match(/versionCode=(\d+)/);
    if (versionCode) target.version_code = versionCode[1];
    const localizedLabel = output.match(/nonLocalizedLabel=([^\s}]+)/);
    if (localizedLabel) {
      applyLabel(target, localizedLabel[1]);
    }
  }
  function parseDumpsysPackageList(output) {
    const apps = /* @__PURE__ */ new Map();
    let current = null;
    for (const line of output.split("\n")) {
      const pkgMatch = line.match(/Package \[([^\]]+)\]/);
      if (pkgMatch) {
        const app_id = pkgMatch[1].trim();
        current = {
          app_id,
          name: app_id,
          version_name: null,
          version_code: null
        };
        apps.set(app_id, current);
        continue;
      }
      if (!current) continue;
      const versionName = line.match(/versionName=([^\s]+)/);
      if (versionName) current.version_name = versionName[1];
      const versionCode = line.match(/versionCode=(\d+)/);
      if (versionCode) current.version_code = versionCode[1];
    }
    return apps;
  }
  function shellQuote(value) {
    return `'${value.replace(/'/g, `'\\''`)}'`;
  }
  function isValidLabel(label, app_id) {
    const value = label.trim();
    if (!value || value === "null") return false;
    if (/^0x[0-9a-fA-F]+$/.test(value)) return false;
    if (value === app_id) return false;
    return true;
  }
  function applyLabel(app, label) {
    if (!isValidLabel(label, app.app_id)) return false;
    app.name = label.trim();
    app.nameResolved = true;
    return true;
  }
  function buildLabelScript(app_id) {
    const pkg = shellQuote(app_id);
    return `
pkg=${pkg}
label=""
for aapt_cmd in aapt /system/bin/aapt; do
  if command -v "$aapt_cmd" >/dev/null 2>&1; then
    apk=$(pm path "$pkg" 2>/dev/null | head -1 | cut -d: -f2)
    if [ -n "$apk" ] && [ -f "$apk" ]; then
      badging=$($aapt_cmd dump badging "$apk" 2>/dev/null)
      label=$(echo "$badging" | grep -o "application-label-zh-CN:'[^']*'" | head -1 | cut -d"'" -f2)
      if [ -z "$label" ]; then
        label=$(echo "$badging" | grep -o "application-label-zh:'[^']*'" | head -1 | cut -d"'" -f2)
      fi
      if [ -z "$label" ]; then
        label=$(echo "$badging" | grep -m1 "application-label:" | cut -d"'" -f2)
      fi
    fi
    break
  fi
done
if [ -z "$label" ]; then
  label=$(dumpsys package "$pkg" 2>/dev/null | grep -m1 "nonLocalizedLabel=" | sed 's/.*nonLocalizedLabel=\\([^ ]*\\).*/\\1/')
  if [ "$label" = "null" ]; then label=""; fi
fi
if [ -z "$label" ]; then
  label=$(pm dump "$pkg" 2>/dev/null | grep -m1 -i "applicationLabel=" | sed 's/.*applicationLabel=\\([^ ]*\\).*/\\1/i')
  if [ "$label" = "null" ]; then label=""; fi
fi
if [ -z "$label" ]; then
  label=$(pm dump "$pkg" 2>/dev/null | grep -m1 -i "Application Label:" | sed 's/.*Application Label:[ ]*//')
fi
if [ -z "$label" ]; then
  label=$(cmd package dump "$pkg" 2>/dev/null | grep -m1 " label=" | sed 's/.* label=//')
  case "$label" in 0x*) label="" ;; esac
fi
printf '%s' "$label"
`.trim();
  }
  async function fetchAppsViaShell(deviceId) {
    const [pmOutput, dumpsysOutput] = await Promise.all([
      runShell(deviceId, "pm list packages -3"),
      runShell(
        deviceId,
        'dumpsys package | grep -E "Package \\[|versionName=|versionCode="'
      )
    ]);
    const apps = parsePackageList(pmOutput);
    const versions = parseDumpsysPackageList(dumpsysOutput);
    for (const app of apps) {
      const version = versions.get(app.app_id);
      if (version) {
        app.version_name = version.version_name;
        app.version_code = version.version_code;
      }
    }
    return apps;
  }
  async function fetchApps(deviceId) {
    try {
      return await apiRequest(`/api/v1/devices/${deviceId}/apps`);
    } catch {
      return fetchAppsViaShell(deviceId);
    }
  }
  async function loadAppDetail(app_id) {
    const deviceId = getDeviceId();
    const app = allApps.find((item) => item.app_id === app_id);
    if (!deviceId || !app || app.detailLoading) return;
    if (app.detailLoaded && app.expanded) {
      app.expanded = false;
      rerender();
      return;
    }
    for (const other of allApps) {
      if (other.app_id !== app_id) other.expanded = false;
    }
    app.detailLoading = true;
    app.expanded = true;
    rerender();
    try {
      const [dumpsysOutput, labelOutput] = await Promise.all([
        runShell(
          deviceId,
          `dumpsys package ${shellQuote(app_id)} | grep -E "versionName=|versionCode=|nonLocalizedLabel="`,
          DETAIL_TIMEOUT_MS
        ),
        runShell(deviceId, buildLabelScript(app_id), DETAIL_TIMEOUT_MS)
      ]);
      mergeDumpsysInfo(app, dumpsysOutput);
      applyLabel(app, labelOutput.trim());
      if (!app.nameResolved) {
        app.name = app.app_id;
      }
      app.detailLoaded = true;
    } catch (err) {
      app.expanded = false;
      statusBar.textContent = `\u83B7\u53D6\u8BE6\u60C5\u5931\u8D25\uFF1A${err instanceof Error ? err.message : String(err)}`;
    } finally {
      app.detailLoading = false;
      rerender();
    }
  }
  async function stopApp(deviceId, appId) {
    await runShell(deviceId, `am force-stop ${shellQuote(appId)}`);
  }
  async function startApp(deviceId, appId) {
    await runShell(deviceId, `monkey -p ${shellQuote(appId)} 1`);
  }
  async function uninstallApp(deviceId, appId) {
    if (!confirm(`\u786E\u5B9A\u5378\u8F7D ${appId}\uFF1F`)) return;
    await runShell(deviceId, `pm uninstall --user 0 ${shellQuote(appId)}`);
    allApps = allApps.filter((a) => a.app_id !== appId);
    rerender();
  }
  function filterApps(apps, keyword) {
    const q = keyword.trim().toLowerCase();
    if (!q) return apps;
    return apps.filter(
      (app) => app.name.toLowerCase().includes(q) || app.app_id.toLowerCase().includes(q)
    );
  }
  function formatVersion(app) {
    if (!app.version_name) return "\u2014";
    return app.version_code ? `${app.version_name} (${app.version_code})` : app.version_name;
  }
  function renderDetailPanel(app) {
    if (app.detailLoading) {
      return '<div class="detail-panel">\u52A0\u8F7D\u4E2D...</div>';
    }
    const nameHint = app.nameResolved ? "" : '<span class="name-hint">\uFF08\u672A\u80FD\u89E3\u6790\u663E\u793A\u540D\uFF0C\u5E38\u89C1\u539F\u56E0\uFF1A\u8BBE\u5907\u65E0 aapt \u5DE5\u5177\uFF0C\u6216\u540D\u79F0\u5B58\u5728\u5B57\u7B26\u4E32\u8D44\u6E90\u4E2D\uFF09</span>';
    return `
    <div class="detail-panel">
      <dl>
        <dt>\u5E94\u7528\u540D\u79F0</dt><dd>${escapeHtml(app.name)}${nameHint}</dd>
        <dt>\u5305\u540D</dt><dd>${escapeHtml(app.app_id)}</dd>
        <dt>\u7248\u672C</dt><dd>${escapeHtml(formatVersion(app))}</dd>
      </dl>
    </div>`;
  }
  function renderApps(apps) {
    if (apps.length === 0) {
      appListEl.innerHTML = `<div class="empty">${allApps.length === 0 ? "\u6682\u65E0\u5E94\u7528" : "\u65E0\u5339\u914D\u7ED3\u679C"}</div>`;
      return;
    }
    appListEl.innerHTML = `
    <table class="app-table">
      <thead>
        <tr>
          <th class="col-pkg">\u5305\u540D</th>
          <th class="col-ver">\u7248\u672C</th>
          <th class="col-action">\u64CD\u4F5C</th>
        </tr>
      </thead>
      <tbody>
        ${apps.map((app) => {
      const detailBtnLabel = app.detailLoading ? "..." : app.expanded ? "\u6536\u8D77" : "\u8BE6\u7EC6";
      const rows = [
        `<tr>
                <td class="col-pkg">${escapeHtml(app.app_id)}</td>
                <td class="col-ver">${escapeHtml(formatVersion(app))}</td>
                <td class="col-action">
                  <button class="btn-action" data-start="${escapeHtml(app.app_id)}">\u542F\u52A8</button>
                  <button class="btn-action" data-stop="${escapeHtml(app.app_id)}">\u505C\u6B62</button>
                  <button class="btn-action btn-uninstall" data-uninstall="${escapeHtml(app.app_id)}">\u5378\u8F7D</button>
                  <button class="btn-detail" data-detail="${escapeHtml(app.app_id)}" ${app.detailLoading ? "disabled" : ""}>${detailBtnLabel}</button>
                </td>
              </tr>`
      ];
      if (app.expanded) {
        rows.push(
          `<tr class="detail-row"><td colspan="3">${renderDetailPanel(app)}</td></tr>`
        );
      }
      return rows.join("");
    }).join("")}
      </tbody>
    </table>`;
  }
  function escapeHtml(text) {
    return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  function updateStatus(filtered) {
    statusBar.textContent = `\u5171 ${allApps.length} \u4E2A\u7B2C\u4E09\u65B9\u5E94\u7528${filtered.length !== allApps.length ? `\uFF0C\u663E\u793A ${filtered.length} \u4E2A` : ""}`;
  }
  function rerender() {
    const filtered = filterApps(allApps, searchInput.value);
    renderApps(filtered);
    updateStatus(filtered);
  }
  async function loadApps() {
    const deviceId = getDeviceId();
    if (!deviceId) {
      statusBar.textContent = "";
      appListEl.innerHTML = '<div class="error">\u7F3A\u5C11 deviceId\uFF0C\u65E0\u6CD5\u52A0\u8F7D\u5E94\u7528\u5217\u8868</div>';
      return;
    }
    refreshBtn.disabled = true;
    statusBar.textContent = "\u52A0\u8F7D\u4E2D...";
    appListEl.innerHTML = "";
    try {
      allApps = await fetchApps(deviceId);
      allApps.sort((a, b) => a.app_id.localeCompare(b.app_id));
      rerender();
    } catch (err) {
      statusBar.textContent = "";
      appListEl.innerHTML = `<div class="error">${escapeHtml(err instanceof Error ? err.message : String(err))}</div>`;
    } finally {
      refreshBtn.disabled = false;
    }
  }
  searchInput.addEventListener("input", rerender);
  refreshBtn.addEventListener("click", loadApps);
  appListEl.addEventListener("click", async (event) => {
    const target = event.target;
    const button = target.closest("button");
    if (!button) return;
    const deviceId = getDeviceId();
    if (!deviceId) return;
    const app_id = button.getAttribute("data-stop") ?? button.getAttribute("data-start") ?? button.getAttribute("data-uninstall") ?? button.getAttribute("data-detail");
    if (!app_id) return;
    if (button.hasAttribute("data-detail")) {
      loadAppDetail(app_id);
      return;
    }
    button.disabled = true;
    try {
      if (button.hasAttribute("data-stop")) {
        statusBar.textContent = `\u6B63\u5728\u505C\u6B62 ${app_id}...`;
        await stopApp(deviceId, app_id);
        statusBar.textContent = `\u5DF2\u505C\u6B62 ${app_id}`;
      } else if (button.hasAttribute("data-start")) {
        statusBar.textContent = `\u6B63\u5728\u542F\u52A8 ${app_id}...`;
        await startApp(deviceId, app_id);
        statusBar.textContent = `\u5DF2\u542F\u52A8 ${app_id}`;
      } else if (button.hasAttribute("data-uninstall")) {
        statusBar.textContent = `\u6B63\u5728\u5378\u8F7D ${app_id}...`;
        await uninstallApp(deviceId, app_id);
        statusBar.textContent = `\u5DF2\u5378\u8F7D ${app_id}`;
      }
    } catch (err) {
      statusBar.textContent = `\u64CD\u4F5C\u5931\u8D25\uFF1A${err instanceof Error ? err.message : String(err)}`;
    } finally {
      button.disabled = false;
    }
  });
  loadApps();
})();
