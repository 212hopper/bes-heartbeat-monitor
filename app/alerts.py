import logging
from typing import Optional

import httpx

from .config import settings

log = logging.getLogger("heartbeat.alerts")


def _teams_payload(title: str, text: str, colour: str) -> dict:
    return {
        "type": "message",
        "attachments": [
            {
                "contentType": "application/vnd.microsoft.card.adaptive",
                "content": {
                    "$schema": "http://adaptivecards.io/schemas/adaptive-card.json",
                    "type": "AdaptiveCard",
                    "version": "1.4",
                    "body": [
                        {"type": "TextBlock", "text": title, "weight": "Bolder", "size": "Medium", "color": colour, "wrap": True},
                        {"type": "TextBlock", "text": text, "wrap": True},
                    ],
                },
            }
        ],
    }


def _slack_payload(title: str, text: str) -> dict:
    return {"text": f"*{title}*\n{text}"}


def _message_id(resp: httpx.Response) -> Optional[str]:
    """A plain Teams Workflow returns 202 with no body. A workflow edited to add a Response action
    can return the posted card's ID in a MessageId header, a {"messageId": ...} body, or a bare body."""
    header = resp.headers.get("MessageId")
    if header:
        return header.strip()
    body = resp.text.strip()
    if not body or body == "1":
        return None
    try:
        data = resp.json()
        if isinstance(data, dict):
            value = data.get("messageId") or data.get("MessageId") or data.get("id")
            return str(value) if value else None
        if isinstance(data, (str, int)):
            return str(data)
    except ValueError:
        pass
    return body if len(body) <= 100 and " " not in body else None


async def send_alert(
    tool: dict, state: str, detail: str, host_label: str = "", reply_to: Optional[str] = None
) -> Optional[str]:
    """Send an alert. Returns the Teams message ID if the workflow returned one."""
    if not settings.alert_webhook_url:
        return None

    kind = "PING" if tool["type"] == "ping" else "PUSH"
    if state == "red":
        title = f"DOWN: {tool['name']}"
        colour = "Attention"
    else:
        title = f"RECOVERED: {tool['name']}"
        colour = "Good"
    text = f"[{kind}] {detail}"
    if host_label and host_label != "-":
        text += f" | Host: {host_label}"

    if settings.alert_webhook_type == "slack":
        payload = _slack_payload(title, text)
    else:
        payload = _teams_payload(title, text, colour)
        payload["toolName"] = tool["name"]
        payload["state"] = "down" if state == "red" else "recovered"
        payload["replyToMessageId"] = reply_to or ""

    try:
        async with httpx.AsyncClient(timeout=30) as client:
            resp = await client.post(settings.alert_webhook_url, json=payload)
        if resp.status_code >= 400:
            log.warning("Alert webhook returned %s: %s", resp.status_code, resp.text[:200])
            return None
        if settings.alert_webhook_type == "teams" and state == "red":
            return _message_id(resp)
    except Exception as exc:
        log.warning("Failed to send alert for %s: %s", tool["name"], exc)
    return None
