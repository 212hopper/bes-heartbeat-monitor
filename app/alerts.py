import logging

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


async def send_alert(tool: dict, state: str, detail: str, host_label: str = "") -> None:
    if not settings.alert_webhook_url:
        return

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

    try:
        async with httpx.AsyncClient(timeout=10) as client:
            resp = await client.post(settings.alert_webhook_url, json=payload)
            if resp.status_code >= 400:
                log.warning("Alert webhook returned %s: %s", resp.status_code, resp.text[:200])
    except Exception as exc:
        log.warning("Failed to send alert for %s: %s", tool["name"], exc)
