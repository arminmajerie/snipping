# Snip MCP control server

The running Snip application exposes a local Unix socket at `/tmp/snip.sock`.
Use the stdio bridge as an MCP server:

```json
{
  "mcpServers": {
    "snip": {
      "command": "python3",
      "args": ["/home/amano/Code/SnippingTool/mcp/snip_mcp.py"]
    }
  }
}
```

The bridge provides tools for reading and changing persistent settings,
showing/hiding/quitting the app, starting native capture modes, capturing an
exact global rectangle, recording and stopping GIFs, cancelling capture, and
driving editor actions. Rectangle coordinates are signed global desktop
coordinates, so multi-monitor layouts and monitors left of the primary display
are supported.

The application must be running for the bridge to connect. The socket is local
only and is created with mode `0660`; no TCP listener is opened.
