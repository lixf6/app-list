/// <reference path="./plugin-runtime.d.ts" />

interface AppInfo {
  app_id: string;
  name: string;
  version_name: string | null;
  version_code: string | null;
  nameResolved?: boolean;
  detailLoaded?: boolean;
  detailLoading?: boolean;
  expanded?: boolean;
}

interface ApiResponse<T> {
  code: number;
  message: string;
  data: T;
}

const searchInput = document.getElementById('search') as HTMLInputElement;
const refreshBtn = document.getElementById('refresh') as HTMLButtonElement;
const statusBar = document.getElementById('status') as HTMLDivElement;
const appListEl = document.getElementById('app-list') as HTMLDivElement;

let allApps: AppInfo[] = [];

const SHELL_TIMEOUT_MS = 60_000;
const DETAIL_TIMEOUT_MS = 15_000;

function getDeviceId(): string | null {
  const fromUrl = new URLSearchParams(window.location.search).get('deviceId');
  if (fromUrl) return fromUrl;
  if (typeof $u !== 'undefined' && $u.deviceId) return $u.deviceId;
  return null;
}

function apiUrl(path: string): string {
  return `${location.protocol}//${location.host}${path}`;
}

async function apiRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(apiUrl(path), {
    ...init,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      ...init?.headers,
    },
  });

  const contentType = res.headers.get('content-type') ?? '';
  if (!contentType.includes('application/json')) {
    throw new Error('API 未就绪');
  }

  const json: ApiResponse<T> = await res.json();
  if (json.code !== 0) {
    throw new Error(json.message || '请求失败');
  }
  return json.data;
}

async function runShell(
  deviceId: string,
  command: string,
  timeoutMs = SHELL_TIMEOUT_MS,
): Promise<string> {
  try {
    const data = await apiRequest<{ output?: string } | string>(
      `/api/v1/devices/${deviceId}/shell`,
      {
        method: 'POST',
        body: JSON.stringify({ command, timeoutMs }),
      },
    );
    if (typeof data === 'string') return data;
    return data.output ?? '';
  } catch {
    const result = await $u.shell({ command, timeoutMs });
    return result.output;
  }
}

function parsePackageList(output: string): AppInfo[] {
  const apps = new Map<string, AppInfo>();
  for (const line of output.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('package:')) continue;
    const app_id = trimmed.slice('package:'.length).trim();
    if (!app_id || apps.has(app_id)) continue;
    apps.set(app_id, {
      app_id,
      name: app_id,
      version_name: null,
      version_code: null,
    });
  }
  return [...apps.values()];
}

function mergeDumpsysInfo(target: AppInfo, output: string): void {
  const versionName = output.match(/versionName=([^\s]+)/);
  if (versionName) target.version_name = versionName[1];

  const versionCode = output.match(/versionCode=(\d+)/);
  if (versionCode) target.version_code = versionCode[1];

  const localizedLabel = output.match(/nonLocalizedLabel=([^\s}]+)/);
  if (localizedLabel) {
    applyLabel(target, localizedLabel[1]);
  }
}

function parseDumpsysPackageList(output: string): Map<string, AppInfo> {
  const apps = new Map<string, AppInfo>();
  let current: AppInfo | null = null;

  for (const line of output.split('\n')) {
    const pkgMatch = line.match(/Package \[([^\]]+)\]/);
    if (pkgMatch) {
      const app_id = pkgMatch[1].trim();
      current = {
        app_id,
        name: app_id,
        version_name: null,
        version_code: null,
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

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function isValidLabel(label: string, app_id: string): boolean {
  const value = label.trim();
  if (!value || value === 'null') return false;
  if (/^0x[0-9a-fA-F]+$/.test(value)) return false;
  if (value === app_id) return false;
  return true;
}

function applyLabel(app: AppInfo, label: string): boolean {
  if (!isValidLabel(label, app.app_id)) return false;
  app.name = label.trim();
  app.nameResolved = true;
  return true;
}

function buildLabelScript(app_id: string): string {
  const pkg = shellQuote(app_id);
  return `
pkg=${pkg}
label=""
for aapt_cmd in aapt /system/bin/aapt; do
  if command -v "\$aapt_cmd" >/dev/null 2>&1; then
    apk=\$(pm path "\$pkg" 2>/dev/null | head -1 | cut -d: -f2)
    if [ -n "\$apk" ] && [ -f "\$apk" ]; then
      badging=\$(\$aapt_cmd dump badging "\$apk" 2>/dev/null)
      label=\$(echo "\$badging" | grep -o "application-label-zh-CN:'[^']*'" | head -1 | cut -d"'" -f2)
      if [ -z "\$label" ]; then
        label=\$(echo "\$badging" | grep -o "application-label-zh:'[^']*'" | head -1 | cut -d"'" -f2)
      fi
      if [ -z "\$label" ]; then
        label=\$(echo "\$badging" | grep -m1 "application-label:" | cut -d"'" -f2)
      fi
    fi
    break
  fi
done
if [ -z "\$label" ]; then
  label=\$(dumpsys package "\$pkg" 2>/dev/null | grep -m1 "nonLocalizedLabel=" | sed 's/.*nonLocalizedLabel=\\([^ ]*\\).*/\\1/')
  if [ "\$label" = "null" ]; then label=""; fi
fi
if [ -z "\$label" ]; then
  label=\$(pm dump "\$pkg" 2>/dev/null | grep -m1 -i "applicationLabel=" | sed 's/.*applicationLabel=\\([^ ]*\\).*/\\1/i')
  if [ "\$label" = "null" ]; then label=""; fi
fi
if [ -z "\$label" ]; then
  label=\$(pm dump "\$pkg" 2>/dev/null | grep -m1 -i "Application Label:" | sed 's/.*Application Label:[ ]*//')
fi
if [ -z "\$label" ]; then
  label=\$(cmd package dump "\$pkg" 2>/dev/null | grep -m1 " label=" | sed 's/.* label=//')
  case "\$label" in 0x*) label="" ;; esac
fi
printf '%s' "\$label"
`.trim();
}

async function fetchAppsViaShell(deviceId: string): Promise<AppInfo[]> {
  const [pmOutput, dumpsysOutput] = await Promise.all([
    runShell(deviceId, 'pm list packages -3'),
    runShell(
      deviceId,
      'dumpsys package | grep -E "Package \\[|versionName=|versionCode="',
    ),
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

async function fetchApps(deviceId: string): Promise<AppInfo[]> {
  try {
    return await apiRequest<AppInfo[]>(`/api/v1/devices/${deviceId}/apps`);
  } catch {
    return fetchAppsViaShell(deviceId);
  }
}

async function loadAppDetail(app_id: string) {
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
        DETAIL_TIMEOUT_MS,
      ),
      runShell(deviceId, buildLabelScript(app_id), DETAIL_TIMEOUT_MS),
    ]);

    mergeDumpsysInfo(app, dumpsysOutput);
    applyLabel(app, labelOutput.trim());

    if (!app.nameResolved) {
      app.name = app.app_id;
    }

    app.detailLoaded = true;
  } catch (err) {
    app.expanded = false;
    statusBar.textContent = `获取详情失败：${err instanceof Error ? err.message : String(err)}`;
  } finally {
    app.detailLoading = false;
    rerender();
  }
}

async function stopApp(deviceId: string, appId: string): Promise<void> {
  await runShell(deviceId, `am force-stop ${shellQuote(appId)}`);
}

async function startApp(deviceId: string, appId: string): Promise<void> {
  await runShell(deviceId, `monkey -p ${shellQuote(appId)} 1`);
}

async function uninstallApp(deviceId: string, appId: string): Promise<void> {
  if (!confirm(`确定卸载 ${appId}？`)) return;
  await runShell(deviceId, `pm uninstall --user 0 ${shellQuote(appId)}`);
  allApps = allApps.filter((a) => a.app_id !== appId);
  rerender();
}

function filterApps(apps: AppInfo[], keyword: string): AppInfo[] {
  const q = keyword.trim().toLowerCase();
  if (!q) return apps;
  return apps.filter(
    (app) =>
      app.name.toLowerCase().includes(q) ||
      app.app_id.toLowerCase().includes(q),
  );
}

function formatVersion(app: AppInfo): string {
  if (!app.version_name) return '—';
  return app.version_code
    ? `${app.version_name} (${app.version_code})`
    : app.version_name;
}

function renderDetailPanel(app: AppInfo): string {
  if (app.detailLoading) {
    return '<div class="detail-panel">加载中...</div>';
  }

  const nameHint = app.nameResolved
    ? ''
    : '<span class="name-hint">（未能解析显示名，常见原因：设备无 aapt 工具，或名称存在字符串资源中）</span>';

  return `
    <div class="detail-panel">
      <dl>
        <dt>应用名称</dt><dd>${escapeHtml(app.name)}${nameHint}</dd>
        <dt>包名</dt><dd>${escapeHtml(app.app_id)}</dd>
        <dt>版本</dt><dd>${escapeHtml(formatVersion(app))}</dd>
      </dl>
    </div>`;
}

function renderApps(apps: AppInfo[]) {
  if (apps.length === 0) {
    appListEl.innerHTML = `<div class="empty">${allApps.length === 0 ? '暂无应用' : '无匹配结果'}</div>`;
    return;
  }

  appListEl.innerHTML = `
    <table class="app-table">
      <thead>
        <tr>
          <th class="col-pkg">包名</th>
          <th class="col-ver">版本</th>
          <th class="col-action">操作</th>
        </tr>
      </thead>
      <tbody>
        ${apps
          .map((app) => {
            const detailBtnLabel = app.detailLoading ? '...' : app.expanded ? '收起' : '详细';
            const rows = [
              `<tr>
                <td class="col-pkg">${escapeHtml(app.app_id)}</td>
                <td class="col-ver">${escapeHtml(formatVersion(app))}</td>
                <td class="col-action">
                  <button class="btn-action" data-start="${escapeHtml(app.app_id)}">启动</button>
                  <button class="btn-action" data-stop="${escapeHtml(app.app_id)}">停止</button>
                  <button class="btn-action btn-uninstall" data-uninstall="${escapeHtml(app.app_id)}">卸载</button>
                  <button class="btn-detail" data-detail="${escapeHtml(app.app_id)}" ${app.detailLoading ? 'disabled' : ''}>${detailBtnLabel}</button>
                </td>
              </tr>`,
            ];
            if (app.expanded) {
              rows.push(
                `<tr class="detail-row"><td colspan="3">${renderDetailPanel(app)}</td></tr>`,
              );
            }
            return rows.join('');
          })
          .join('')}
      </tbody>
    </table>`;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function updateStatus(filtered: AppInfo[]) {
  statusBar.textContent = `共 ${allApps.length} 个第三方应用${filtered.length !== allApps.length ? `，显示 ${filtered.length} 个` : ''}`;
}

function rerender() {
  const filtered = filterApps(allApps, searchInput.value);
  renderApps(filtered);
  updateStatus(filtered);
}

async function loadApps() {
  const deviceId = getDeviceId();
  if (!deviceId) {
    statusBar.textContent = '';
    appListEl.innerHTML = '<div class="error">缺少 deviceId，无法加载应用列表</div>';
    return;
  }

  refreshBtn.disabled = true;
  statusBar.textContent = '加载中...';
  appListEl.innerHTML = '';

  try {
    allApps = await fetchApps(deviceId);
    allApps.sort((a, b) => a.app_id.localeCompare(b.app_id));
    rerender();
  } catch (err) {
    statusBar.textContent = '';
    appListEl.innerHTML = `<div class="error">${escapeHtml(err instanceof Error ? err.message : String(err))}</div>`;
  } finally {
    refreshBtn.disabled = false;
  }
}

searchInput.addEventListener('input', rerender);

refreshBtn.addEventListener('click', loadApps);

appListEl.addEventListener('click', async (event) => {
  const target = event.target as HTMLElement;
  const button = target.closest('button') as HTMLElement | null;
  if (!button) return;

  const deviceId = getDeviceId();
  if (!deviceId) return;

  const app_id =
    button.getAttribute('data-stop') ??
    button.getAttribute('data-start') ??
    button.getAttribute('data-uninstall') ??
    button.getAttribute('data-detail');
  if (!app_id) return;

  if (button.hasAttribute('data-detail')) {
    loadAppDetail(app_id);
    return;
  }

  button.disabled = true;
  try {
    if (button.hasAttribute('data-stop')) {
      statusBar.textContent = `正在停止 ${app_id}...`;
      await stopApp(deviceId, app_id);
      statusBar.textContent = `已停止 ${app_id}`;
    } else if (button.hasAttribute('data-start')) {
      statusBar.textContent = `正在启动 ${app_id}...`;
      await startApp(deviceId, app_id);
      statusBar.textContent = `已启动 ${app_id}`;
    } else if (button.hasAttribute('data-uninstall')) {
      statusBar.textContent = `正在卸载 ${app_id}...`;
      await uninstallApp(deviceId, app_id);
      statusBar.textContent = `已卸载 ${app_id}`;
    }
  } catch (err) {
    statusBar.textContent = `操作失败：${err instanceof Error ? err.message : String(err)}`;
  } finally {
    button.disabled = false;
  }
});

loadApps();
