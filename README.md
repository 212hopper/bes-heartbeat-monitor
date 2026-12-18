# BES Heartbeat Monitor

A central hub that shows the health of internally built tools running across the Portainer servers.

- **Push tools** call the hub's API on every run. They show up on the dashboard automatically the first time they send a heartbeat, so nobody has to register them.
- **Ping monitors** are for hosted web tools that don't run on a schedule. You add them in the dashboard with a name, IP or hostname, and port, and the hub checks that the port accepts TCP connections every 60 seconds.
- Rows go **amber** when they are overdue and **red** when they are down. Red and recovered events can be posted to a Microsoft Teams or Slack webhook.

## Status rules

| Type | Green | Amber | Red |
|------|-------|-------|-----|
| Push | Before `next_expected_utc` | Up to `GRACE_MINUTES` (default 15) past it | More than `GRACE_MINUTES` past it |
| Ping | Last check succeeded | 1 or 2 failed checks in a row | `PING_FAIL_THRESHOLD` (default 3) failed checks in a row |

"Last seen" is the time the hub received the heartbeat, not the time the tool reported, so a wrong clock on the tool's server doesn't make it look late or early.

## Hosts and friendly names

The hub records the IP address each heartbeat comes from, so tools don't have to say where they run. If a tool moves to another server, its row shows the new host on its next heartbeat.

Click **Hosts** in the top bar, or click any host in the table, to see every IP the hub knows about: heartbeat sources and ping monitor targets. Give an IP a friendly name (for example `Portainer 02`) and that name is shown in the table and in alerts instead of the raw address. The yellow number on the Hosts button counts IPs that are in use but not yet named.

Things to know:

- Tools must reach the hub directly. If traffic goes through NAT or a load balancer, every tool behind it shows the same IP. Behind a reverse proxy, set `FORWARDED_ALLOW_IPS` to the proxy's IP.
- Tools running on the same server as the hub reach it through Docker, so they arrive from the gateway of the hub's Docker network (for example `172.18.0.1`). The hub detects this gateway at startup and records those heartbeats as the IP in `HUB_HOST`, so they group with that server's other tools. Set `LOCAL_HOST_IP` if `HUB_HOST` is a DNS name. If some local tools still show a Docker address, add it (or a range such as `172.16.0.0/12`) to `LOCAL_SOURCE_IPS`. The startup log shows which addresses are being remapped.
- Older integrations that still send a `host` field keep working. The field is ignored.

## Deploying in Portainer

1. In Portainer go to **Stacks > Add stack** and choose **Repository**.
2. Enter this GitHub repository's URL and branch (`main`). If the repo is private, add credentials or a personal access token. Leave the compose path as `docker-compose.yml`.
3. Under **Environment variables**, add at least `API_KEY` and `HUB_HOST` (the server's IP or DNS name). The `.env` file is gitignored, so Portainer will not see it when deploying from GitHub. The other variables are optional (see `.env.example`).
4. Click **Deploy the stack**. Portainer builds the image from the `Dockerfile` instead of pulling one.
5. Open `http://<server>:3010` (or the `PORT` you set).

To update after pushing changes to GitHub, open the stack and click **Pull and redeploy**, or turn on GitOps updates. The tool list is kept in the `heartbeat_data` volume, so it survives redeploys.

The container needs to be able to reach ping monitor targets. On the default bridge network it can reach other servers on the LAN.

### Running locally

```bash
cp .env.example .env    # then set API_KEY
docker compose up -d --build
```

## Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `API_KEY` | (required) | Global key that tools send in the `X-API-Key` header. The app will not start without it. |
| `SHOW_API_KEY` | `false` | `true` shows the API key in the dashboard's integration section, code examples and AI agent prompt. Only use it on internal deployments. `false` shows a placeholder. |
| `HUB_HOST` | empty | IP or DNS name of the server running the hub, as the tools reach it. Combined with `PORT` to build the API URL in the dashboard's integration instructions (for example `http://10.0.0.10:3010`). You can also give a full URL such as `https://heartbeat.example.com`. If empty, the dashboard uses the address in your browser. |
| `LOCAL_HOST_IP` | host part of `HUB_HOST` | IP recorded for tools running on the same server as the hub |
| `LOCAL_SOURCE_IPS` | empty | Extra comma-separated IPs or CIDRs to treat as "this server", on top of the auto-detected Docker gateway |
| `PORT` | `3010` | Host port to publish |
| `GRACE_MINUTES` | `15` | Minutes past `next_expected_utc` before a push tool turns red |
| `CHECK_INTERVAL_SECONDS` | `60` | How often ping checks and alert evaluation run |
| `PING_TIMEOUT_SECONDS` | `5` | Timeout for each TCP connect |
| `PING_FAIL_THRESHOLD` | `3` | Failed checks in a row before a ping monitor turns red |
| `ALERT_WEBHOOK_URL` | empty | Teams (Workflows / Incoming Webhook) or Slack webhook URL. Leave empty to turn alerts off. |
| `ALERT_WEBHOOK_TYPE` | `teams` | `teams` or `slack` |
| `FORWARDED_ALLOW_IPS` | `127.0.0.1` | Only needed behind a reverse proxy. Set it to the proxy's IP so the real tool IP is read from `X-Forwarded-For`. |

Generate a key with:

```bash
python -c "import secrets; print(secrets.token_urlsafe(32))"
```

## Teams alerts and threaded replies

By default each alert is a new post in the channel. The recovered post says when the down alert was raised and how long ago, but it isn't linked to the down post.

The hub can post the recovered message as a reply under the original down post. To get that, edit the Teams workflow so it returns the ID of the card it posts. A standard Workflows webhook replies `202` with no body, so the hub has nothing to reply to until you make this change. Until then alerts keep working as separate posts.

The hub adds these fields to every Teams payload, next to the usual `attachments`:

| Field | Value |
|-------|-------|
| `toolName` | Tool name |
| `state` | `down` or `recovered` |
| `replyToMessageId` | ID of the original down post, or empty |

Edit the workflow (Teams: **Workflows > your flow > Edit**, or in Power Automate) as follows:

1. Keep the **When a Teams webhook request is received** trigger.
2. Add a **Condition**: `empty(triggerBody()?['replyToMessageId'])` is equal to `true`.
3. **If yes** (new down alert):
   - **Post card in a chat or channel**: post in a channel, pick the team and channel. Adaptive Card: `triggerBody()?['attachments'][0]['content']`
   - **Response**: status code `200`, add a header `MessageId` with the **Message ID** output from the step above.
4. **If no** (recovery for an existing alert):
   - **Reply with an adaptive card in a channel**: same team and channel. Message ID: `triggerBody()?['replyToMessageId']`. Adaptive Card: `triggerBody()?['attachments'][0]['content']`
   - **Response**: status code `200`.
5. Save. The webhook URL stays the same.

The hub reads the ID from the `MessageId` header, from a JSON body `{"messageId": "..."}`, or from a body that contains only the ID. Slack incoming webhooks don't return message IDs, so Slack alerts are always separate posts.

## Integration guide for tool makers

**Using an AI coding agent?** Open the dashboard, expand **How to integrate a tool** and use the **AI agent prompt** section. Enter the tool's display name and interval if you know them, click **Copy prompt**, and paste it into the agent in your app's repository. The prompt includes this hub's URL, the key when `SHOW_API_KEY=true`, the exact payload, the timing rules and the error-handling requirements.

Send a `POST` to `/api/heartbeat` at the end of every run, with the API key in the `X-API-Key` header.

```json
{
  "name": "Invoice Sync",
  "current_utc": "2026-12-18T13:00:00Z",
  "next_expected_utc": "2026-12-18T13:15:00Z",
  "message": "Processed 42 rows"
}
```

| Field | Required | Notes |
|-------|----------|-------|
| `name` | Yes | Display name, max 100 chars. It is the unique key and is not case sensitive, so use the same name every time. |
| `current_utc` | Yes | ISO 8601. Times with no timezone are treated as UTC. |
| `next_expected_utc` | Yes | When you expect to send the next heartbeat. Must be later than `current_utc`. |
| `message` | No | Short status text, max 500 chars |

Responses:

- `200`: accepted
- `401`: missing or wrong API key (nothing is stored)
- `409`: the name belongs to a ping monitor
- `422`: validation error (details in the response body)

Set `next_expected_utc` to your schedule interval after the current run. For example, a job that runs every 15 minutes should send now + 15 minutes. The grace period covers small delays.

### curl

```bash
curl -X POST "http://heartbeat-host:3010/api/heartbeat" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: YOUR_API_KEY" \
  -d '{"name":"Invoice Sync","current_utc":"2026-12-18T13:00:00Z","next_expected_utc":"2026-12-18T13:15:00Z"}'
```

### Python

```python
import requests
from datetime import datetime, timedelta, timezone

now = datetime.now(timezone.utc)
requests.post(
    "http://heartbeat-host:3010/api/heartbeat",
    headers={"X-API-Key": "YOUR_API_KEY"},
    json={
        "name": "Invoice Sync",
        "current_utc": now.isoformat(),
        "next_expected_utc": (now + timedelta(minutes=15)).isoformat(),
    },
    timeout=10,
)
```

### PowerShell

```powershell
$now = (Get-Date).ToUniversalTime()
$body = @{
    name              = "Invoice Sync"
    current_utc       = $now.ToString("o")
    next_expected_utc = $now.AddMinutes(15).ToString("o")
} | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri "http://heartbeat-host:3010/api/heartbeat" `
    -Headers @{ "X-API-Key" = "YOUR_API_KEY" } -ContentType "application/json" -Body $body
```

A failed heartbeat call should never break your tool. Wrap it in a try/except (or try/catch) and use a short timeout.

## Other endpoints

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/tools` | All tools with their computed status |
| `POST` | `/api/monitors` | Add a ping monitor: `{"name", "host", "port", "url"}`. `url` is optional. It's the link behind the tool's name on the dashboard, and defaults to `http://host:port` (`https://` on port 443). |
| `PUT` | `/api/monitors/{name}` | Edit a ping monitor's name, host or port (same body). Changing the host or port resets its check history. |
| `GET` | `/api/hosts` | Known IP addresses, friendly names and the tools that use them |
| `PUT` | `/api/hosts/{ip}` | Set a friendly name: `{"friendly_name": "Portainer 02"}` (use `null` to clear) |
| `DELETE` | `/api/hosts/{ip}` | Forget a host and its friendly name |
| `DELETE` | `/api/tools/{name}` | Remove a tool. A push tool comes back if it sends another heartbeat. |
| `GET` | `/api/config` | Settings the dashboard displays (no secrets) |
| `GET` | `/health` | Container healthcheck |

The dashboard, adding monitors and removing tools need no login. The hub is meant for an internal network only, and only `POST /api/heartbeat` requires the key.
