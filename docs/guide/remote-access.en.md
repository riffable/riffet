# Remote access

> Chinese version: [remote-access.md](./remote-access.md)

Back to [README](../../README.md). This document explains how to run a Riffet server on another machine (Mac or Linux, such as a devbox) and connect to it from a browser, Mac app, Android, or iPhone. For full startup flags, see [Operations, deployment, and maintenance](operations.en.md); for the threat model, see [SECURITY.en.md](../SECURITY.en.md).

All clients connect to any server the same way: full URL plus a one-time pairing code, or by scanning a pairing QR code. Pairing codes are generated on the server with `riffet pair`, expire after 5 minutes, and can be used once. An already connected client can also generate a pairing code and QR code for its current server (**Pair a new device**) to add another device.

## Choosing a method

| Scenario | Listen address | Recommendation |
| --- | --- | --- |
| Same machine | `127.0.0.1` (default) | No token or pairing required |
| Same LAN | `0.0.0.0` | Scan QR on phone; use HTTPS or a trusted network in browsers |
| Across networks | See below | Corporate VPN, Tailscale, or WireGuard; do not expose the server to the public internet |

## Localhost

```bash
riffet
```

By default, Riffet listens on `127.0.0.1:4337` with tokenless local access. The local Mac app connects automatically without pairing.

## LAN

On the server:

```bash
riffet restart --host 0.0.0.0 --auth
riffet pair
```

For a local server managed by the Mac app, you can also enable **Allow devices on the same network** in **Settings › Connections** or click the matching button on the pairing page: the server switches to LAN listening with authentication and restarts when idle, after which browsers on the same machine must sign in as well. For first-time startup, use `riffet start --host 0.0.0.0`; specifying any non-loopback address enables authentication by default. `riffet pair` prints the server's LAN addresses, pairing code, and QR code. On headless servers, do not run bare `riffet`, which tries to open a browser after startup; use `riffet start`.

By default, the server advertises itself on the LAN via mDNS (disable with `--no-mdns` or `RIFFET_MDNS=0`) so mobile apps on the same network can discover it. Binding to a specific IP disables mDNS advertisement, requiring manual address entry. Some corporate networks drop multicast traffic; if discovery fails, connect using the URL or QR code.

When opening another server's Web workbench through a server link, onboarding and **Pair a new device** use that target server's own address and port, matching `riffet pair` run on the target machine. Forwarded `*.localhost` ports work only on the local machine; phones must be able to reach the target server directly.

When Android and iPhone scan a direct-connection QR code containing a fingerprint, they verify the server certificate over TLS on the same port before redeeming the pairing code. Opening a LAN address over plaintext HTTP in a browser grants read-only access—you cannot send messages, open terminals, or change settings; native apps use device tokens obtained via pairing and are not restricted by this rule. To operate from a browser, use an HTTPS URL (see below) or the browser on the server machine itself. **Settings › Devices** lets you allow such plaintext browser sessions, at the cost that anyone on the same network can impersonate them and run commands through the agent. When traffic already travels inside an encrypted network (such as WireGuard or a corporate VPN subnet), mark that CIDR block as encrypted with `--trust-network 10.8.0.0/24`; Tailscale addresses are treated as encrypted by default. <!-- privacy: allow example subnet -->

## Across networks

### Tailscale, WireGuard, or corporate VPN

Recommended. The server is reachable only inside your private network and needs no extra TLS setup.

```bash
riffet restart --host 0.0.0.0 --auth
riffet pair
```

- When connecting via a virtual network IP (such as Tailscale's `100.x.y.z`), it belongs to a server network interface, so Host validation passes automatically and `riffet pair` lists it among the URLs.
- When connecting by hostname (MagicDNS or internal DNS), add the hostname to the allowlist or requests will be rejected with `INVALID_HOST`:

  ```bash
  riffet restart --host 0.0.0.0 --auth --allow-host dev-box.tailnet.ts.net
  ```

  `--allow-host` can be repeated and is saved with the startup config. By default, `riffet pair` lists only interface IPs and `*.local`; to include a custom hostname in the QR code, run `riffet pair --url dev-box.corp.example:4337`.
- Addresses entered without a port default to `4337` (`dev-box.tailnet.ts.net` resolves to `http://dev-box.tailnet.ts.net:4337`), unless prefixed with `https://`, which defaults to `443`.

### SSH tunnel

When accessing from a single computer, you do not need to open a server port. Keep the server listening on `127.0.0.1` with authentication enabled (`riffet restart --auth`):

```bash
ssh -L 4337:127.0.0.1:4337 dev-box
```

Then open `http://127.0.0.1:4337` locally and sign in with the access token printed by `riffet token` on the server, or run `riffet pair --url http://127.0.0.1:4337` on the server and enter the pairing code locally. The tunnel reaches only that single computer; phones still need a directly reachable address.

### HTTPS reverse proxy

Use this when you already have a trusted private network and internal domain names, with the proxy providing browser-trusted HTTPS certificates. Listen on loopback with authentication enabled and add the hostname to the allowlist:

```bash
riffet restart --host 127.0.0.1 --auth --allow-host riffet.internal.example
```

Caddy example:

```caddyfile
riffet.internal.example {
    reverse_proxy 127.0.0.1:4337
}
```

Requirements:

- The proxy must preserve the original `Host` header (Caddy does this by default; nginx requires `proxy_set_header Host $host`) and forward WebSocket upgrades, which terminals and live events depend on.
- `--auth` must be enabled. Tokenless mode rejects requests carrying forwarding headers or a non-loopback `Host`, returning `LOCAL_ACCESS_ONLY` through a proxy.
- The proxy should set `X-Forwarded-Proto: https` (Caddy and `tailscale serve` do this by default) so generated pairing payloads use `https`.
- Run `riffet pair --url https://riffet.example.com` on the server, or sign in through that domain in Web and use **Pair a new device**; the QR code will use that domain, `https`, and port `443`.
- Do not expose this to the public internet. Anyone holding a device token effectively has your user's agent and terminal permissions on the server.

Limitations:

- When listening on loopback, `riffet pair` requires `--url` to specify the client-facing address, or it refuses to output a pairing code.
- Hostnames in QR codes are taken only from the validated `Host` header, never `X-Forwarded-Host`; if a proxy rewrites `Host`, both QR codes and Host validation will behave unexpectedly.

## Security

- See [SECURITY.en.md](../SECURITY.en.md) for the credential and permission model. Pairing a device grants it your user's agent permissions on the server; there is currently no read-only pairing tier.
- Never use plaintext HTTP outside loopback and trusted private networks. Manual HTTP URLs or legacy HTTP pairing payloads without a fingerprint may transmit the initial code exchange in plaintext.
- Each device receives an independent device token that can be revoked individually from the device list in **Settings › Connections**; revocation immediately disconnects its live connections.
- Pairing codes are single-use and valid for 5 minutes, and login and pairing endpoints are rate-limited. The access token (`riffet token`) never enters QR codes.

## Connecting clients

First run `riffet pair` on the server, or open **Pair a new device** from any already connected client.

- Web: Open the server URL in a browser and enter the pairing code on the login page. A signed-in Web session can also use **Connect to another server** under **Settings › Connections**: enter the URL and pairing code, or paste the pairing payload into the URL field; touch devices can scan the QR code directly. Web connects to one server at a time and navigates to the new server's URL when switching.
- Mac app: **Settings › Connections** lists the local and paired servers for switching or forgetting; **Connect to server…** takes a URL and pairing code (pasting the payload into the URL field fills both). The local server requires no pairing.
- Android and iPhone: Scan the QR code, enter the URL and pairing code, or select a server discovered on the LAN. Multiple servers can be saved and switched in settings; forgetting a server deletes only the credentials on that device.
- Adding another device to the current server: Open **Pair a new device** on a connected client to show a QR code and pairing code, then scan or enter them on the new device within 5 minutes.

The address generated by **Pair a new device** reflects your current connection: the LAN IP if connected over LAN, or the allowed hostname if connected over an allowed domain. If the server listens on localhost only, the UI warns that other devices cannot connect.
