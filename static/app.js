const REFRESH_MS = 30000;
let config = { grace_minutes: 15, check_interval_seconds: 60, ping_fail_threshold: 3, alerts_enabled: false };
let lastRefresh = null;
let toolsByName = {};
let allTools = [];
let hostFilter = "";
let statusFilter = "";
let typeFilter = "";
let editingName = null;

const $ = (sel) => document.querySelector(sel);

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c]);
}

function formatUtc(iso) {
  if (!iso) return "";
  return iso.replace("T", " ").replace("Z", " UTC");
}

function relative(iso) {
  if (!iso) return "never";
  const diff = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  const future = diff < 0;
  const s = Math.abs(diff);
  let text;
  if (s < 60) text = `${s}s`;
  else if (s < 3600) text = `${Math.floor(s / 60)}m`;
  else if (s < 86400) text = `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  else text = `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
  return future ? `in ${text}` : `${text} ago`;
}

function timeCell(iso, extra) {
  if (!iso) return `<span class="muted">-</span>`;
  const sub = [formatUtc(iso), extra].filter(Boolean).join(" | ");
  return `${escapeHtml(relative(iso))}<span class="sub">${escapeHtml(sub)}</span>`;
}

function hostCell(t) {
  if (!t.host_ip) return `<span class="muted">-</span>`;
  const sub = t.host_name ? t.host_ip : "unnamed - click to name";
  return `<a href="#" class="host-link" data-ip="${escapeHtml(t.host_ip)}">${escapeHtml(t.host)}</a>`
    + `<span class="sub">${escapeHtml(sub)}</span>`;
}

function renderRow(t) {
  const latency = t.type === "ping" && t.last_latency_ms != null ? `${t.last_latency_ms} ms` : "";
  const lastSeen = t.type === "ping" && !t.last_seen_utc && t.last_check_utc
    ? `<span class="muted">never reachable</span>`
    : timeCell(t.last_seen_utc);
  return `
    <tr class="row-${t.status}">
      <td><span class="dot dot-${t.status}" title="${t.status}"></span></td>
      <td>${t.link_url
        ? `<a class="name tool-link" href="${escapeHtml(t.link_url)}" target="_blank" rel="noopener" title="Open ${escapeHtml(t.link_url)}">${escapeHtml(t.name)}</a>`
        : `<span class="name">${escapeHtml(t.name)}</span>`}</td>
      <td><span class="badge badge-${t.type}">${t.type.toUpperCase()}</span></td>
      <td>${hostCell(t)}</td>
      <td>${lastSeen}</td>
      <td>${timeCell(t.next_expected_utc, latency)}</td>
      <td class="message">${escapeHtml(t.message || "")}</td>
      <td class="col-actions">
        ${t.type === "ping" ? `<button class="btn btn-small btn-edit" data-name="${escapeHtml(t.name)}">Edit</button>` : ""}
        <button class="btn btn-remove" data-name="${escapeHtml(t.name)}">Remove</button>
      </td>
    </tr>`;
}

function renderHostFilter(tools) {
  const select = $("#host-filter");
  const hosts = new Map();
  tools.forEach((t) => {
    if (!t.host_ip) return;
    const entry = hosts.get(t.host_ip) || { label: t.host_name || t.host_ip, count: 0, red: 0 };
    entry.count++;
    if (t.status === "red") entry.red++;
    hosts.set(t.host_ip, entry);
  });
  if (hostFilter && !hosts.has(hostFilter)) hosts.set(hostFilter, { label: hostFilter, count: 0, red: 0 });

  const sorted = [...hosts.entries()].sort((a, b) => a[1].label.localeCompare(b[1].label));
  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const serverCount = sorted.filter(([, h]) => h.count > 0).length;
  select.innerHTML = `<option value="">All servers (${plural(serverCount, "server")})</option>` + sorted.map(([ip, h]) => {
    const extra = h.label !== ip ? ` - ${ip}` : "";
    const down = h.red ? `, ${h.red} down` : "";
    return `<option value="${escapeHtml(ip)}">${escapeHtml(h.label)}${escapeHtml(extra)} (${plural(h.count, "tool")}${down})</option>`;
  }).join("");
  select.value = hostFilter;
  $("#clear-filter").hidden = !hostFilter && !typeFilter;
}

function renderTypeFilter(tools) {
  const onHost = hostFilter ? tools.filter((t) => t.host_ip === hostFilter) : tools;
  const push = onHost.filter((t) => t.type === "push").length;
  const ping = onHost.filter((t) => t.type === "ping").length;
  const select = $("#type-filter");
  select.innerHTML = `
    <option value="">All types (${onHost.length})</option>
    <option value="push">Push (${push})</option>
    <option value="ping">Ping (${ping})</option>`;
  select.value = typeFilter;
}

function render(tools) {
  allTools = tools;
  toolsByName = Object.fromEntries(tools.map((t) => [t.name, t]));
  renderHostFilter(tools);
  renderTypeFilter(tools);

  const onHost = tools.filter((t) => (!hostFilter || t.host_ip === hostFilter) && (!typeFilter || t.type === typeFilter));
  const counts = { green: 0, amber: 0, red: 0 };
  onHost.forEach((t) => { if (counts[t.status] !== undefined) counts[t.status]++; });
  $("#count-total").textContent = onHost.length;
  $("#count-green").textContent = counts.green;
  $("#count-amber").textContent = counts.amber;
  $("#count-red").textContent = counts.red;
  document.querySelectorAll(".stat[data-status]").forEach((el) => {
    el.classList.toggle("stat-active", el.dataset.status === statusFilter);
  });

  const visible = statusFilter ? onHost.filter((t) => t.status === statusFilter) : onHost;
  const statusWord = { green: "healthy", amber: "overdue", red: "down" }[statusFilter];
  let empty = "No tools yet. They appear automatically on their first heartbeat, or add a ping monitor.";
  if (hostFilter || statusWord || typeFilter) {
    const words = [statusWord, typeFilter].filter(Boolean).join(" ");
    empty = `No ${words ? words + " " : ""}tools${hostFilter ? " on this server" : ""}.`;
  }
  $("#tools-body").innerHTML = visible.length
    ? visible.map(renderRow).join("")
    : `<tr><td colspan="8" class="empty">${empty}</td></tr>`;

  const totalRed = tools.filter((t) => t.status === "red").length;
  document.title = totalRed ? `(${totalRed} down) Heartbeat Monitor` : "Heartbeat Monitor";
}

function syncFilterUrl() {
  const url = new URL(window.location.href);
  if (hostFilter) url.searchParams.set("host", hostFilter);
  else url.searchParams.delete("host");
  if (statusFilter) url.searchParams.set("status", statusFilter);
  else url.searchParams.delete("status");
  if (typeFilter) url.searchParams.set("type", typeFilter);
  else url.searchParams.delete("type");
  history.replaceState(null, "", url);
  render(allTools);
}

function setHostFilter(ip) {
  hostFilter = ip || "";
  syncFilterUrl();
}

function setStatusFilter(status) {
  statusFilter = status && status !== statusFilter ? status : "";
  syncFilterUrl();
}

function setupHostFilter() {
  const params = new URLSearchParams(window.location.search);
  hostFilter = params.get("host") || "";
  statusFilter = ["green", "amber", "red"].includes(params.get("status")) ? params.get("status") : "";
  typeFilter = ["push", "ping"].includes(params.get("type")) ? params.get("type") : "";
  $("#host-filter").addEventListener("change", (e) => setHostFilter(e.target.value));
  $("#type-filter").addEventListener("change", (e) => { typeFilter = e.target.value; syncFilterUrl(); });
  $("#clear-filter").addEventListener("click", () => { hostFilter = ""; typeFilter = ""; syncFilterUrl(); });
  document.querySelectorAll(".stat[data-status]").forEach((el) => {
    el.addEventListener("click", () => setStatusFilter(el.dataset.status));
  });
}

function renderFooter() {
  const parts = [
    `Last refresh ${lastRefresh ? lastRefresh.toISOString().replace("T", " ").slice(0, 19) + " UTC" : "-"}`,
    `Push grace period ${config.grace_minutes} min`,
    `Ping check every ${config.check_interval_seconds}s, red after ${config.ping_fail_threshold} failures`,
    `Alerts ${config.alerts_enabled ? "on" : "off"}`,
  ];
  $("#footer").textContent = parts.join("  |  ");
}

async function refresh() {
  try {
    const res = await fetch("/api/tools", { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    render(data.tools);
    if (!$("#hosts-dialog").open) loadHosts();
    lastRefresh = new Date();
    $("#error-banner").hidden = true;
  } catch (err) {
    $("#error-banner").textContent = `Could not load tools: ${err.message}`;
    $("#error-banner").hidden = false;
  }
  renderFooter();
}

async function loadConfig() {
  try {
    const res = await fetch("/api/config");
    if (res.ok) config = await res.json();
  } catch (_) { /* keep defaults */ }
}

async function removeTool(name) {
  if (!confirm(`Remove "${name}" from the list?\n\nPush tools will reappear if they send another heartbeat.`)) return;
  const res = await fetch(`/api/tools/${encodeURIComponent(name)}`, { method: "DELETE" });
  if (!res.ok && res.status !== 404) alert(`Failed to remove: HTTP ${res.status}`);
  refresh();
}

function errorText(data) {
  if (!data || !data.detail) return "Request failed";
  if (typeof data.detail === "string") return data.detail;
  return data.detail.map((d) => `${d.loc ? d.loc[d.loc.length - 1] : "field"}: ${d.msg}`).join("; ");
}

function openMonitorDialog(tool) {
  const form = $("#add-form");
  form.reset();
  $("#add-error").hidden = true;
  editingName = tool ? tool.name : null;
  $("#add-title").textContent = tool ? "Edit ping monitor" : "Add ping monitor";
  $("#add-submit").textContent = tool ? "Save" : "Add";
  if (tool) {
    form.elements.name.value = tool.name;
    form.elements.host.value = tool.target_host;
    form.elements.port.value = tool.target_port;
    form.elements.url.value = tool.link_url_override || "";
  }
  $("#add-dialog").showModal();
}

function setupDialog() {
  const dialog = $("#add-dialog");
  const form = $("#add-form");
  const errorBox = $("#add-error");

  $("#add-btn").addEventListener("click", () => openMonitorDialog(null));
  $("#add-cancel").addEventListener("click", () => dialog.close());

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const payload = {
      name: fd.get("name"), host: fd.get("host"), port: Number(fd.get("port")), url: fd.get("url") || null,
    };
    const url = editingName ? `/api/monitors/${encodeURIComponent(editingName)}` : "/api/monitors";
    const res = await fetch(url, {
      method: editingName ? "PUT" : "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (res.ok) {
      dialog.close();
      refresh();
      setTimeout(refresh, (Number(config.ping_timeout_seconds) || 5) * 1000 + 1000);
    } else {
      errorBox.textContent = errorText(await res.json().catch(() => null));
      errorBox.hidden = false;
    }
  });
}

function renderHosts(hosts, focusIp) {
  const unnamed = hosts.filter((h) => !h.friendly_name && h.tool_count > 0).length;
  const pill = $("#unnamed-count");
  pill.textContent = unnamed;
  pill.hidden = unnamed === 0;
  pill.title = `${unnamed} host(s) without a friendly name`;

  $("#hosts-body").innerHTML = hosts.length
    ? hosts.map((h) => `
      <tr data-ip="${escapeHtml(h.ip)}" class="${h.ip === focusIp ? "row-focus" : ""}">
        <td><code>${escapeHtml(h.ip)}</code></td>
        <td><input class="host-name" maxlength="100" placeholder="e.g. Portainer 02" value="${escapeHtml(h.friendly_name || "")}"></td>
        <td title="${escapeHtml(h.tool_names || "")}">${h.tool_count}<span class="sub">${escapeHtml(h.tool_names || "no tools")}</span></td>
        <td>${h.last_heartbeat_utc ? timeCell(h.last_heartbeat_utc) : `<span class="muted">-</span>`}</td>
        <td class="col-actions">
          <button class="btn btn-accent btn-small host-save">Save</button>
          <button class="btn btn-remove host-delete" ${h.tool_count > 0 ? "disabled title=\"Still used by tools\"" : ""}>Delete</button>
        </td>
      </tr>`).join("")
    : `<tr><td colspan="5" class="empty">No hosts yet. They appear when a tool sends its first heartbeat.</td></tr>`;

  if (focusIp) {
    const input = $(`#hosts-body tr[data-ip="${CSS.escape(focusIp)}"] .host-name`);
    if (input) { input.focus(); input.select(); }
  }
}

async function loadHosts(focusIp) {
  try {
    const res = await fetch("/api/hosts", { cache: "no-store" });
    if (res.ok) renderHosts((await res.json()).hosts, focusIp);
  } catch (_) { /* table refresh shows connection errors */ }
}

async function saveHost(row) {
  const ip = row.dataset.ip;
  const name = row.querySelector(".host-name").value.trim();
  const res = await fetch(`/api/hosts/${encodeURIComponent(ip)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ friendly_name: name || null }),
  });
  if (!res.ok) { alert(`Failed to save: ${errorText(await res.json().catch(() => null))}`); return; }
  const btn = row.querySelector(".host-save");
  btn.textContent = "Saved";
  setTimeout(() => { btn.textContent = "Save"; }, 1200);
  loadHosts();
  refresh();
}

async function deleteHost(row) {
  const ip = row.dataset.ip;
  if (!confirm(`Delete host ${ip} and its friendly name?`)) return;
  await fetch(`/api/hosts/${encodeURIComponent(ip)}`, { method: "DELETE" });
  loadHosts();
}

function openHosts(focusIp) {
  loadHosts(focusIp);
  $("#hosts-dialog").showModal();
}

function setupHosts() {
  $("#hosts-btn").addEventListener("click", () => openHosts());
  $("#hosts-close").addEventListener("click", () => $("#hosts-dialog").close());
  $("#hosts-body").addEventListener("click", (e) => {
    const row = e.target.closest("tr[data-ip]");
    if (!row) return;
    if (e.target.closest(".host-save")) saveHost(row);
    if (e.target.closest(".host-delete")) deleteHost(row);
  });
  $("#hosts-body").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target.classList.contains("host-name")) saveHost(e.target.closest("tr"));
  });
}

function buildAgentPrompt(apiBase) {
  const url = `${apiBase}/api/heartbeat`;
  const name = $("#agent-name").value.trim();
  const interval = parseInt($("#agent-interval").value, 10);
  const grace = config.grace_minutes;
  const keyLine = config.api_key
    ? `\`${config.api_key}\``
    : "NOT PROVIDED. Ask the user for it. Never invent one.";
  const nameLine = name
    ? `Use exactly: \`${name}\``
    : "Not decided yet. Propose a short, human-readable name based on what this app does, and confirm it with the user before finishing.";
  const intervalLine = Number.isFinite(interval) && interval > 0
    ? `The user says this app runs, or should heartbeat, every ${interval} minute(s). Use that interval.`
    : "Not given. Work it out from the code (cron expressions, schedulers, sleep loops, Portainer/compose config). If it's ambiguous, ask the user rather than guessing.";

  return `# Task: add a heartbeat to this application for the BES Heartbeat Monitor

This application must report to an internal monitoring hub that shows a live dashboard of tools and alerts the team in Microsoft Teams when a tool goes quiet. Implement the integration below exactly as specified. Where something is marked "ask the user", stop and ask. Don't assume.

## 1. API contract (fixed: do not change field names or formats)

POST ${url}
Headers:
  Content-Type: application/json
  X-API-Key: <API key, see section 4>

JSON body:
  name               string, required, max 100 chars. Dashboard display name and the tool's unique ID (case-insensitive). Must be IDENTICAL on every call.
  current_utc        string, required. Current time in ISO 8601 UTC, e.g. "2026-12-18T13:00:00Z".
  next_expected_utc  string, required. ISO 8601 UTC time when this app will send its NEXT heartbeat. Must be later than current_utc.
  message            string, optional, max 500 chars. Short human-readable status, e.g. "Processed 42 rows". Omit if there's nothing useful to say.

Do NOT send hostname, IP or any other fields. The hub records the caller's IP itself.

Responses:
  200  accepted
  401  missing or wrong API key: configuration error, log it clearly
  409  name already used by a ping monitor: tell the user, a different name is needed
  422  validation error: the response body explains which field is wrong

## 2. How the hub judges health (this decides next_expected_utc)

- Green until next_expected_utc.
- Amber for up to ${grace} minutes after it.
- Red, plus a Teams alert, after that. The next heartbeat clears it.

So next_expected_utc = the time the next heartbeat will REALISTICALLY be sent. Don't pad it by hours (that hides outages) and don't make it shorter than the real interval (that causes false alerts). The ${grace}-minute grace already covers small delays.

## 3. Where in the code to send it

First work out how this app runs, then use the matching pattern:

A) Scheduled job (cron, scheduler, loop that does work every N minutes):
   Send ONE heartbeat at the END of each SUCCESSFUL run, with next_expected_utc = now + N minutes.
   Do NOT send when the run fails. Missing heartbeats are how failures become visible.

B) Long-running service (web app, API, bot, worker, dashboard):
   Start a background timer/thread/task that sends every 5 minutes, with next_expected_utc = now + 5 minutes.
   Send one heartbeat at startup as well. If the app has a cheap internal health signal (main loop alive, DB reachable), only send when it's healthy.

C) Irregular or event-driven runs:
   Use the longest normal gap between runs as N. If that's unclear, ask the user.

Interval for this app: ${intervalLine}

## 4. Configuration

- Read these from environment variables, following the project's existing config pattern:
    HEARTBEAT_URL      default: ${url}
    HEARTBEAT_API_KEY  the API key
    HEARTBEAT_NAME     the display name
- API key: ${keyLine}
  Do NOT hard-code the key in source files. Put it in the environment, add the variables with placeholder values to .env.example (or the equivalent), and add them to docker-compose.yml under environment: if the project has one. The app is deployed as a Portainer stack, so the user will set the real values there.
- Tool display name: ${nameLine}
- If HEARTBEAT_API_KEY is empty or unset, skip heartbeats and log that once at startup, so local development still works.

## 5. Implementation rules

- The heartbeat must NEVER break, block or slow the app. Use a 10 second timeout, catch every exception, log a warning and carry on. No unbounded retries. At most one quick retry.
- For services (pattern B), send from the background, never on the request path.
- Use the language's standard HTTP client or one the project already depends on. Don't add heavy new dependencies.
- Generate timestamps from the system clock in UTC, with a timezone (for example Python: datetime.now(timezone.utc).isoformat(), JavaScript: new Date().toISOString(), PowerShell: (Get-Date).ToUniversalTime().ToString("o")).
- Keep it in one small, clearly named module or function (for example send_heartbeat()), so it's easy to find and remove.

## 6. Verify before finishing

1. Trigger one heartbeat (run the function directly or start the app) and confirm the hub responds 200.
   Reference request:
   curl -X POST "${url}" -H "Content-Type: application/json" -H "X-API-Key: <key>" -d '{"name":"<name>","current_utc":"<now>","next_expected_utc":"<now + interval>"}'
2. The tool should appear on the dashboard at ${apiBase} within 30 seconds.

## 7. Report back to the user

Finish with a short summary covering:
- the file(s) and function where the heartbeat is sent, and which pattern (A, B or C) you used
- the interval and how next_expected_utc is calculated
- the environment variables to set in the Portainer stack (HEARTBEAT_API_KEY, HEARTBEAT_NAME, and HEARTBEAT_URL if not using the default)
- anything you had to assume`;
}

function renderIntegration() {
  const apiBase = config.public_url || window.location.origin;
  document.querySelectorAll(".origin").forEach((el) => { el.textContent = apiBase; });
  document.querySelectorAll(".api-key").forEach((el) => { el.textContent = config.api_key || "YOUR_API_KEY"; });
  $("#api-key-display").textContent = config.api_key || "Hidden on this deployment. Ask the hub owner for the key.";
  $("#api-key-display").classList.toggle("muted", !config.api_key);
  $("#copy-key").hidden = !config.api_key;
  $("#agent-prompt").textContent = buildAgentPrompt(apiBase);
}

async function copyText(text, button) {
  try {
    await navigator.clipboard.writeText(text);
  } catch (_) {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
  const original = button.textContent;
  button.textContent = "Copied";
  setTimeout(() => { button.textContent = original; }, 1500);
}

function setupIntegration() {
  $("#agent-name").addEventListener("input", renderIntegration);
  $("#agent-interval").addEventListener("input", renderIntegration);
  $("#copy-prompt").addEventListener("click", (e) => copyText($("#agent-prompt").textContent, e.currentTarget));
  $("#copy-key").addEventListener("click", (e) => copyText(config.api_key || "", e.currentTarget));
}

function tickClock() {
  $("#clock").textContent = new Date().toISOString().replace("T", " ").slice(0, 19) + " UTC";
}

document.addEventListener("DOMContentLoaded", async () => {
  $("#tools-body").addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-remove");
    if (btn) removeTool(btn.dataset.name);
    const edit = e.target.closest(".btn-edit");
    if (edit && toolsByName[edit.dataset.name]) openMonitorDialog(toolsByName[edit.dataset.name]);
    const link = e.target.closest(".host-link");
    if (link) { e.preventDefault(); openHosts(link.dataset.ip); }
  });
  setupDialog();
  setupHosts();
  setupHostFilter();
  tickClock();
  setInterval(tickClock, 1000);
  await loadConfig();
  setupIntegration();
  renderIntegration();
  await refresh();
  setInterval(refresh, REFRESH_MS);
});
