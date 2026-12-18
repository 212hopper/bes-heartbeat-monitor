const REFRESH_MS = 30000;
let config = { grace_minutes: 15, check_interval_seconds: 60, ping_fail_threshold: 3, alerts_enabled: false };
let lastRefresh = null;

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

function renderRow(t) {
  const latency = t.type === "ping" && t.last_latency_ms != null ? `${t.last_latency_ms} ms` : "";
  const lastSeen = t.type === "ping" && !t.last_seen_utc && t.last_check_utc
    ? `<span class="muted">never reachable</span>`
    : timeCell(t.last_seen_utc);
  return `
    <tr class="row-${t.status}">
      <td><span class="dot dot-${t.status}" title="${t.status}"></span></td>
      <td><span class="name">${escapeHtml(t.name)}</span></td>
      <td><span class="badge badge-${t.type}">${t.type.toUpperCase()}</span></td>
      <td>${escapeHtml(t.host || "-")}</td>
      <td>${lastSeen}</td>
      <td>${timeCell(t.next_expected_utc, latency)}</td>
      <td class="message">${escapeHtml(t.message || "")}</td>
      <td class="col-actions"><button class="btn btn-remove" data-name="${escapeHtml(t.name)}">Remove</button></td>
    </tr>`;
}

function render(tools) {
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

function setupDialog() {
  const dialog = $("#add-dialog");
  const form = $("#add-form");
  const errorBox = $("#add-error");

  $("#add-btn").addEventListener("click", () => {
    form.reset();
    errorBox.hidden = true;
    dialog.showModal();
  });
  $("#add-cancel").addEventListener("click", () => dialog.close());

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const payload = { name: fd.get("name"), host: fd.get("host"), port: Number(fd.get("port")) };
    const res = await fetch("/api/monitors", {
      method: "POST",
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

function tickClock() {
  $("#clock").textContent = new Date().toISOString().replace("T", " ").slice(0, 19) + " UTC";
}

document.addEventListener("DOMContentLoaded", async () => {
  $("#tools-body").addEventListener("click", (e) => {
    const btn = e.target.closest(".btn-remove");
    if (btn) removeTool(btn.dataset.name);
  });
  setupDialog();
  tickClock();
  setInterval(tickClock, 1000);
  await loadConfig();
  const apiBase = config.public_url || window.location.origin;
  document.querySelectorAll(".origin").forEach((el) => { el.textContent = apiBase; });
  await refresh();
  setInterval(refresh, REFRESH_MS);
});
