---
name: send-location
description: Send a native clickable WhatsApp map location pin (`send_location` tool) with latitude, longitude, and optional venue name, address, or URL. Use when recommending a place, meeting point, or directions where a native map pin is more helpful than plain coordinates. Do not use for plain text replies (use `send_message`).
---

# Sending WhatsApp Location Pins

You have a session-scoped `send_location` tool bound to the active `chatJid`.

## Parameters
- **`latitude`** (`-90` to `90`) and **`longitude`** (`-180` to `180`) in decimal degrees.
- **`name`** (optional): Venue or landmark name displayed prominently on the pin card.
- **`address`** (optional): Street address or neighborhood context.
- **`url`** (optional): Map or website link.
- **`replyToMessageId`** (optional): Target WhatsApp message ID (`msg:<id>` or from `chat_history`) to quote-reply with the pin.
