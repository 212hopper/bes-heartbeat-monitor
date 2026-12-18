const REFRESH_MS = 30000;
let config = { grace_minutes: 15, check_interval_seconds: 60, ping_fail_threshold: 3, alerts_enabled: false };
let lastRefresh = null;
let toolsByName = {};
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

function render(tools) {
  toolsByName = Object.fromEntries(tools.map((t) => [t.name, t]));
  const counts = { green: 0, amber: 0, red: 0 };
  tools.forEach((t) => { if (counts[t.status] !== undefined) counts[t.status]++; });
  $("#count-total").textContent = tools.length;
  $("#count-green").textContent = counts.green;
  $("#count-amber").textContent = counts.amber;
  $("#count-red").textContent = counts.red;

  $("#tools-body").innerHTML = tools.length
    ? tools.map(renderRow).join("")
    : `<tr><td colspan="8" class="empty">No tools yet. They appear automatically on their first heartbeat, or add a ping monitor.</td></tr>`;

  document.title = counts.red ? `(${counts.red} down) Heartbeat Monitor` : "Heartbeat Monitor";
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
  tickClock();
  setInterval(tickClock, 1000);
  await loadConfig();
  const apiBase = config.public_url || window.location.origin;
  document.querySelectorAll(".origin").forEach((el) => { el.textContent = apiBase; });
  await refresh();
  setInterval(refresh, REFRESH_MS);
});
