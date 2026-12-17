# Arcus MCP Server

MCP (Model Context Protocol) server that connects AI agents to the Arcus Smart Home platform via the client-bridge WebSocket API.

## Architecture

```
Claude Code <--stdio--> MCP Server <--WebSocket--> Client Bridge <--Kafka--> Arcus Smart Home Platform
```

- **Transport**: stdio for MCP (or [HTTP](#http-mode)), WebSocket for Arcus bridge
- **Language**: TypeScript (ES2022, Node16 modules)
- **Dependencies**: `@modelcontextprotocol/sdk`, `ws`, `zod`

## Configuration

| Env Var | Required | Description |
|---------|----------|-------------|
| `ARCUS_BRIDGE_URL` | Yes | Bridge URL (e.g. `https://client-bridge.example.com`) |
| `ARCUS_USERNAME` | Yes* | Login username |
| `ARCUS_PASSWORD` | Yes* | Login password |
| `ARCUS_API_KEY` | No | API key for direct API server connection (replaces username/password) |
| `ARCUS_AUTH_TOKEN` | No | Skip login, use existing auth token directly |
| `ARCUS_PLACE_ID` | No | Place to make active when connecting, so tools work without calling `set_active_place` first. `list_places` shows the IDs. If Arcus refuses it, the server stays connected without a place: tools that need one say why, and `list_places` and `set_active_place` still work |
| `ARCUS_ENABLE_WRITE` | No | Set to `1` or `true` to enable device commands, alarm control, pairing, etc. Any other value, including `0`, leaves writes off |
| `ARCUS_ENABLE_ADMIN` | No | Set to `1` or `true` to register the admin hub debug tools |
| `FEATURES` | No | [Optional features](#optional-features) to turn on, comma-separated, e.g. `personal_info` |
| `ARCUS_DEBUG` | No | Set to `1` to log all WebSocket traffic to stderr |

*Not required if `ARCUS_AUTH_TOKEN` is set.

## Setup

```bash
npm install
npm run build
```

### Claude Code integration

```bash
claude mcp add arcus -s user \
  -e ARCUS_BRIDGE_URL=https://client-bridge.example.com \
  -e ARCUS_USERNAME=user@example.com \
  -e ARCUS_PASSWORD=password \
  -e ARCUS_ENABLE_WRITE=1 \
  -- node /path/to/arcus-mcp-server/dist/index.js
```

Or with an API key (skips login, auto-selects place):

```bash
claude mcp add arcus -s user \
  -e ARCUS_BRIDGE_URL=https://client-bridge.example.com \
  -e ARCUS_API_KEY=your-api-key \
  -e ARCUS_ENABLE_WRITE=1 \
  -- node /path/to/arcus-mcp-server/dist/index.js
```

To remove:

```bash
claude mcp remove arcus
```

## HTTP mode

With `ARCUS_MCP_TRANSPORT=http` the server speaks MCP over streamable HTTP at `POST /mcp`, for clients on other machines. **Keep it on a private network**: it has a bearer token but no TLS, so the token and everything it says about your home cross the network in the clear.

| Env Var | Default | Description |
|---------|---------|-------------|
| `ARCUS_MCP_TRANSPORT` | `stdio` | `stdio` or `http`; anything else is an error |
| `ARCUS_MCP_TOKEN` | none | Required. Every request to `/mcp` must send it as `Authorization: Bearer <token>`, or gets 401. Make one with `openssl rand -hex 32` |
| `ARCUS_MCP_HOST` | `127.0.0.1` | Address to listen on; `0.0.0.0` in a container |
| `ARCUS_MCP_PORT` | `8000` | Port to listen on |
| `ARCUS_MCP_ALLOWED_HOSTS` | loopback names | `Host` headers `/mcp` answers, whole, with the port clients use, comma-separated (e.g. `10.0.0.5:3013`); any other gets 421, against DNS rebinding. Unset, only `127.0.0.1`, `localhost` and `[::1]` with `ARCUS_MCP_PORT`. Required when `ARCUS_MCP_HOST` isn't a loopback address |

The Arcus settings above apply as well. Set `ARCUS_PLACE_ID` unless you use an API key, which selects its own first place.

- **One session for all clients.** Every request gets its own MCP server, with no MCP session to lose in a restart, but all share one connection to Arcus. So two tools are never offered over HTTP, even with writes on: `set_active_place`, which would move every client to another place, and `list_events`, which would take the events from the others. `send_message` and `device_command` refuse `sess:SetActivePlace` for the same reason.
- **Only read-only tools unless writes are on.** Without `ARCUS_ENABLE_WRITE`, only tools marked `readOnlyHint: true` exist; calling another by name fails as unknown. With it, anyone with the token can unlock doors and disarm the alarm.
- `GET /healthz` answers 200 without a token, whatever the `Host`. It says nothing about Arcus, where the server connects on the first tool call.
- A request body may be up to 256 KiB.
- Logs go to stderr. Don't set `ARCUS_DEBUG` here: it logs what Arcus says about your home.

### Container

```bash
docker build -t arcus-mcp-server .

# ARCUS_API_KEY and ARCUS_MCP_TOKEN, in a file only you can read
docker run -d --name arcus-mcp --env-file ./arcus-mcp.env \
  -e ARCUS_BRIDGE_URL=https://client-bridge.example.com \
  -e ARCUS_MCP_TRANSPORT=http \
  -e ARCUS_MCP_HOST=0.0.0.0 \
  -e ARCUS_MCP_ALLOWED_HOSTS=10.0.0.5:3013 \
  -p 10.0.0.5:3013:8000 \
  --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
  arcus-mcp-server
```

It runs as the image's `node` user and writes no files. Publish it on a private address, as here: `-p 3013:8000` would listen on every one the host has.

## Source Files

| File | Description |
|------|-------------|
| `src/index.ts` | Entry point. Creates MCP server on stdio or HTTP, lazy bridge connection via `ensureConnected()` |
| `src/http.ts` | HTTP mode: its settings, token and Host checks, a stateless MCP server per request |
| `src/bridge-client.ts` | WebSocket/REST client. Login, correlation-based request/response, event buffering, auto-reconnect |
| `src/capabilities.ts` | Auto-generated capability constants from Arcus Smart Home platform definitions |
| `src/features.ts` | Optional features, parsed from `FEATURES` at startup |
| `src/redact.ts` | Personal details removed from replies and events unless `personal_info` is on |
| `src/tools/` | The 38 MCP tools (+6 admin), one module per area (places, devices, locks, rules, scenes, alarm, hub, events, messages) |
| `src/tools/shared.ts` | Write guard, place guard, blocklist, Error-reply handling, annotation presets |
| `src/tools/summarize.ts` | Response summarizers and Z-Wave node ID decoding |
| `docs/arcus-protocol.md` | Protocol reference gathered from real client traffic |

## MCP Tools (38 + 6 admin)

### Session & Places
| Tool | Description |
|------|-------------|
| `list_places` | List all places (homes) accessible to the user |
| `set_active_place` | Activate a place — required before any device/scene/alarm operations |

### Devices
| Tool | Description |
|------|-------------|
| `list_devices` | List all devices at active place (summarized) |
| `get_device` | Get full attributes of a single device |
| `get_devices` | Batch get — fetches multiple devices in parallel |
| `device_command` | Send command to a device (switch, lock, dimmer, thermostat, shade, etc.) |
| `identify_device` | Flash LED or play sound on a device to physically identify it |
| `start_pairing` | Put the hub into pairing mode for new or reconnecting devices |

### Door Locks
| Tool | Description |
|------|-------------|
| `doorlock_buzz_in` | Temporarily unlock a door lock (auto-relocks in 30 seconds) |
| `doorlock_authorize_person` | Authorize a person's PIN on a door lock |
| `doorlock_deauthorize_person` | Deauthorize a person's PIN from a door lock |

### Scenes & Rules
| Tool | Description |
|------|-------------|
| `list_scenes` | List scenes at active place |
| `fire_scene` | Execute a scene |
| `list_rules` | List automation rules |
| `delete_rule` | Delete a rule |
| `enable_rule` | Enable a rule |
| `disable_rule` | Disable a rule |
| `list_rule_templates` | List rule template categories, or templates in a category |
| `resolve_rule_template` | Resolve a template's variables to valid device/person options |
| `create_rule` | Create a rule from a template with variable mappings |

### Alarm
| Tool | Description |
|------|-------------|
| `arm_alarm` | Arm alarm (ON=full, PARTIAL=perimeter). Supports bypass for triggered devices |
| `disarm_alarm` | Disarm alarm |
| `list_incidents` | List alarm incidents |

### Infrastructure
| Tool | Description |
|------|-------------|
| `get_hub` | Get hub status (model, firmware, connection state, battery, Z-Wave/Zigbee info) |
| `reboot_hub` | Reboot the hub |
| `list_subsystems` | List subsystems (alarm, safety, care, etc.) |
| `zwave_network_info` | Get Z-Wave network info including node metrics, neighbors, routing, and zombies |
| `zwave_heal` | Start a Z-Wave network heal |
| `zwave_cancel_heal` | Cancel a Z-Wave network heal in progress |
| `zwave_remove_zombie` | Remove a zombie node from the Z-Wave network |
| `zigbee_network_info` | Get Zigbee network information |
| `zigbee_get_stats` | Get Zigbee radio statistics |
| `zigbee_scan` | Scan the Zigbee network for devices and channel information |

### Events & Monitoring
| Tool | Description |
|------|-------------|
| `list_events` | Drain buffered platform events. Filters out subcare/subsafety noise, groups consecutive duplicates |
| `list_care_status` | Peek at care/safety events without draining. Shows latest unique per type |
| `list_history` | List recent history entries from the platform |
| `list_persons` | List persons at the active place |

### Advanced
| Tool | Description |
|------|-------------|
| `send_message` | Escape hatch — send any message type to any destination |

### Admin (ARCUS_ENABLE_ADMIN=1)
| Tool | Description |
|------|-------------|
| `hub_syslog` | Get hub system log |
| `hub_bootlog` | Get hub boot log |
| `hub_processes` | Get running processes on the hub |
| `hub_load` | Get system load on the hub |
| `hub_agent_db` | Get hub agent database |
| `hub_files` | Get file listing from the hub |

## Optional Features

Some features are off unless you list them in `FEATURES`, comma-separated. Unknown names are reported on stderr at startup.

| Feature | Turns on |
|---------|----------|
| `personal_info` | Email addresses, phone numbers, street addresses, locations and billing details in tool results (see [Personal Info](#personal-info)) |

## Safety Guards

### Write Guard
All mutating operations require `ARCUS_ENABLE_WRITE=1` (or `true`). Without it, device commands, device identify, alarm control, scene firing, rule creation/deletion, hub reboot, Zigbee scans, and pairing are blocked.

### Personal Info
Unless `FEATURES` includes `personal_info`, the server removes personal details from every platform reply and event as it arrives, so no tool returns them, `send_message` included. That covers email addresses, phone numbers, street addresses (including those in place lists and invitations), map coordinates, the home's public IP address and Wi-Fi BSSID, the hub's cellular phone number and SIM identifiers, push notification tokens and billing details. The list is in `src/redact.ts`. People's names are kept, since lock access is granted by person.

### Place Guard
Tools that operate on a place (`list_devices`, `get_device`, `get_devices`, `device_command`, `list_history`, `list_persons`, `delete_rule`, `fire_scene`, `get_hub`, `reboot_hub`) check that a place is set before making any bridge requests. This prevents "Tsk Tsk, you are not authorized" errors that trigger security alerts on the backend.

### Blocklist
16 destructive message types are blocked in both `device_command` and `send_message`:
- Account/place/person deletion and removal
- Hub deregistration and factory reset
- Device removal (normal and forced)
- Scene and rule deletion (rules can still be deleted with the dedicated `delete_rule` tool, which is annotated destructive)
- Password changes

### Error Replies
The platform answers a refused or failed request with an `Error` message rather than failing the request. Every tool reports these (and timeouts or a dropped connection) as an MCP error result (`isError: true`) with the platform's message and code, so a refused unlock or disarm never looks like success. `get_devices` reports per-device failures inline instead.

### Tool Annotations
Every tool carries MCP annotations so clients can decide what to auto-approve. Lookups are `readOnlyHint: true`. Writes declare `destructiveHint` (true for unlocking, lock PIN changes, disarming, disabling or deleting rules, firing scenes, rebooting the hub, removing Z-Wave nodes, `device_command` and `send_message`) and `idempotentHint`. `list_events` is not marked read-only because it drains the event buffer. Sending `sess:SetActivePlace` through `send_message` also switches the active place used by the other tools. Only `send_message` is `openWorldHint: true`, since it can reach any platform destination.

## Key Design Decisions

- **Lazy connection**: Bridge connects on first tool call, not at startup. This avoids blocking MCP stdio transport during login/WebSocket handshake.
- **Response summarizers**: Every list tool extracts only the useful fields from raw platform responses to minimize token usage. For example, `list_devices` returns name, address, type, vendor, model, connection state, and capability-specific state (switch, lock, temperature, etc.) instead of 50+ raw attributes per device.
- **Compact JSON**: All tool responses use `JSON.stringify(x)` (no pretty-print) except where readability matters (`set_active_place`, `get_device`).
- **Event buffer**: Unsolicited WebSocket messages are buffered (max 100). `list_events` drains and groups them. `subcare:`/`subsafety:` events are filtered to a separate `list_care_status` tool since they fire constantly.
- **Auto-reconnect**: WebSocket reconnects with exponential backoff (1s, 2s, 5s, 10s, 30s). On reconnect, the active place is automatically restored.
- **Parallel requests**: `set_active_place` runs the two-phase connection flow (SetActivePlace + GetAttributes in parallel, then GetHub + ListSubsystems in parallel). `get_devices` fetches all requested devices in parallel.

## Device Command Examples

All device commands use `base:SetAttributes`:

```
# Turn on a switch
device_command(addr, "base:SetAttributes", {"swit:state": "ON"})

# Lock a door
device_command(addr, "base:SetAttributes", {"doorlock:lockstate": "LOCKED"})

# Set thermostat
device_command(addr, "base:SetAttributes", {"therm:heatsetpoint": 72})

# Dim a light to 50%
device_command(addr, "base:SetAttributes", {"dim:brightness": 50})

# Set shade position (0=closed, 100=open)
device_command(addr, "base:SetAttributes", {"shade:level": 75})
```

## Protocol Notes

See `docs/arcus-protocol.md` for the full protocol reference. Key gotchas:

- `SessionCreated` message type has no `sess:` prefix
- Place field is `placeName` (not `name`) in SessionCreated
- Outgoing messages need a top-level `type` field mirroring `payload.messageType`
- No `source` field in outgoing headers
- Hub address format: `SERV:<hubId>:hub` (e.g. `SERV:LWH-7138:hub`)
- Scenes/rules use service destinations (`SERV:scene:`, `SERV:rule:`) with `placeId` in attributes
- To arm alarm with triggered sensors, use `subalarm:ArmBypassed` instead of `subalarm:Arm`
- Pairing: `subpairing:StartPairing` then `subpairing:Search` to `SERV:subpairing:<placeId>`
