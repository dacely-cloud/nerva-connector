<div align="center">

<img src="https://raw.githubusercontent.com/dacely-cloud/nerva-connector/main/assets/windows/nerva-connector-logo.png" alt="Nerva" width="128" height="128" />

# Nerva Connector

### Your computer, connected to Nexa.

<sub>Open apps, work with files and use the desktop on Windows, macOS and Linux, with the access you choose.</sub>

<br/>

[![Windows native runtime](https://github.com/dacely-cloud/nerva-connector/actions/workflows/windows-state.yml/badge.svg)](https://github.com/dacely-cloud/nerva-connector/actions/workflows/windows-state.yml)
[![Platforms](https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux-ff7a00?labelColor=0e1520)](#install)
[![Node.js](https://img.shields.io/badge/Node.js-26-5fa04e?labelColor=0e1520&logo=nodedotjs&logoColor=white)](https://nodejs.org/)

<br/>

<img src="https://img.shields.io/badge/TypeScript-3178c6?style=for-the-badge&logo=typescript&logoColor=white" alt="TypeScript" />
<img src="https://img.shields.io/badge/Rust-000000?style=for-the-badge&logo=rust&logoColor=white" alt="Rust" />
<img src="https://img.shields.io/badge/C%23-512bd4?style=for-the-badge" alt="C#" />

<br/>
<br/>

[Install](#install) · [First start](#first-start) · [MCP](#mcp) · [Development & deployment](DEPLOYMENT.md)

</div>

---

## Introduction

Nerva Connector lets Nexa use your computer when you ask it to: open programs, read and write files, look at the
screen and use the mouse and keyboard. Link your computer to your Nerva account, choose what Nexa can do and
pick a folder for its work. Access lasts while the connector runs, and you can turn off full computer access
at any time.

## Install

### Windows

1. Download `Nerva-Connector-Setup-<version>-x64.exe` (`-arm64.exe` for ARM PCs).
2. Run it. If Windows says **Windows protected your PC**, click **More info**, then **Run anyway**.
3. Choose a writable installation folder with **Browse…** if you want a custom location, then click **Install**. No administrator rights are needed. Check **Start Nerva Connector in the background when I
   sign in** if Nexa should be able to use this computer whenever it is on.

Nerva Connector is added to the Start menu (and the desktop, if you leave that checked) and opens when setup
finishes. Continue with [First start](#first-start).

### macOS

1. Download `Nerva-Connector-Setup-<version>-arm64.dmg` for Apple Silicon, or `-x64.dmg` for an Intel Mac.
2. Open the disk image and drag **Nerva Connector** to **Applications**, or another folder you choose.
3. Open **Nerva Connector**. It opens its setup and connection console in Terminal. Node is included.

Current macOS builds are signed locally for bundle integrity. Public distribution with Gatekeeper trust requires
the publisher's Developer ID signature and notarization; the build does not claim those are present.

So Nexa can see the screen and use the mouse and keyboard, allow **Screen Recording** and **Accessibility** for
Terminal in **System Settings → Privacy & Security**, then quit and reopen the connector.

### Linux

Download `Nerva-Connector-Setup-<version>-x64.run` (`-arm64.run` on ARM64 Linux), then run:

```sh
sh ./Nerva-Connector-Setup-0.1.2-x64.run
```

It installs for your account without administrator rights, Node, npm or a compiler. Open **Nerva Connector** from
the applications menu, or type `connector` in a terminal: the installer adds that command to `~/.local/bin`. If your
terminal does not find it, `~/.local/bin` is not on your `PATH` yet; most desktops add it when you next log in, or
add `export PATH="$HOME/.local/bin:$PATH"` to `~/.profile`. A desktop terminal emulator is needed for the menu
shortcut. To choose another program location, add `--destination "$HOME/Programs/Nerva Connector"`; an absolute path,
a `~/` path or a path relative to the current folder all work. Use
`--no-shortcuts` to skip the menu shortcut and the `connector` command, for example on a machine without a desktop;
then run `~/.local/lib/nerva-connector/nerva-connector` instead. Close the connector before manually running
another installer. Installed before version 0.1.47? Run the current installer once to add the `connector` command.

Only you may be able to change the folders on the way to the program, `~/.local/bin`, `~/.local/share` and the
account link. Debian, Ubuntu and their derivatives create `~/.local` and `~/.local/share` as mode 775 in your own
same-named group, which counts as yours. If the installer names a folder that other accounts can change, remove
their write access with `chmod go-w` on that folder, or choose another `--destination`.

### Linux server without a screen

Paste this into the server's terminal, over SSH for example:

```sh
curl -fsSL https://nervalabs.com/downloads/connector/linux/install.sh | sh
```

It downloads the current version for the server's processor, checks it, asks whether Nexa may use the server, and
shows a code. Open **https://nervalabs.com/chat/connectors** in any browser, choose **Add machine** and enter the
code. The connector then runs in the background and starts with the server.

Nexa works as the account that ran the command. Run it as root when Nexa should install software or change the
system. Without root, the connector runs as a service of that account; the setup may ask for `sudo` once, so that it
also runs while nobody is logged in. Ubuntu, Debian, Fedora and other glibc systems on x86-64 or ARM64 are supported.

Options go after `sh -s --`. With `--access`, no question is asked:

```sh
curl -fsSL https://nervalabs.com/downloads/connector/linux/install.sh | sh -s -- --name "GPU box" --access full-computer
```

`--folder DIR` chooses where new work starts, and `--access pairing-only` links the server without letting Nexa use
it. Running the command again updates the connector and keeps the link.

The installer registers `connector` as a command that works at once, through `/usr/local/bin`. Without root or `sudo`
it extends the account's `PATH` instead, which new terminals pick up.

| Command                                       | What it does                                     |
| --------------------------------------------- | ------------------------------------------------ |
| `connector headless setup`                    | Link this server, choose the access and start it |
| `connector headless status`                   | Show the service, link, connection and access    |
| `connector headless start`, `stop`, `restart` | Control the background connector                 |
| `connector headless remove`                   | Stop it and remove the service; the link stays   |

A container without systemd, such as a rented GPU pod, gets a plain background process instead. Add
`connector headless start` to its start command so the connector returns after a restart, and keep
`~/.local` on storage that survives it.

## First start

The connector asks a few questions. Use the arrow keys and Enter; Esc goes back.

1. **Get started.**
2. **Name** this computer. This is the name you see in Nerva.
3. **What Nexa can do:**
    - **Just connect for now**: Nexa sees that the computer is online, nothing more.
    - **Full computer**: Nexa can open programs, read and write files, see the screen and use the mouse and
      keyboard. You can turn this off at any time with `/disable-host`.
4. **Folder** Nexa works in. Press Enter to keep `Nexa Tasks` in your home folder.
5. **At sign-in** (Windows): start in the background when you sign in, or only when you open it.
6. **Review** your choices and press Enter.
7. **Link** the computer to your account: the connector shows a code. Open
   **https://nervalabs.com/chat/connectors**, enter the code and approve.

The screen then shows **Connected**. Nexa can use the computer while the connector runs: on Windows, while its icon
is next to the clock; on macOS and Linux, while the window is open.

### Setup without a terminal

For an unattended install, answer the setup questions with options instead:

```sh
connector setup --name "Build VM" --folder /srv/tasks --access pairing-only
```

Every option is optional and keeps the saved or default answer (`--access` is `pairing-only` or `full-computer`). The
command saves the choices, prepares the link configuration and creates this computer's device key, then prints only
its public key as JSON. It does not link the computer, connect to the network or turn on full computer access:
run `connector` to link it, and approve full computer access separately once it is linked. On Linux without the
`connector` command, and on macOS, use the installed `nerva-connector` launcher in its place. Running it again
with the same answers changes nothing and prints the same key.

## Everyday use

Open the connector:

- **Windows:** click the Nerva icon next to the clock (it may be under the **^** arrow), or Start menu →
  **Nerva Connector**.
- **macOS:** Applications → **Nerva Connector**.
- **Linux:** open **Nerva Connector** from the applications menu, or type `connector` in a terminal.

On Linux, `connector` also runs one-off commands without opening the console:

| Command                       | What it does                                                    |
| ----------------------------- | --------------------------------------------------------------- |
| `connector`                   | Open the connector                                              |
| `connector status`            | Show whether this computer is linked and connected              |
| `connector setup --name NAME` | Save setup answers (`--folder`, `--access`) without the console |
| `connector permissions`       | Approve local file access                                       |
| `connector system-info`       | Show this computer's processor, memory and graphics             |
| `connector logout`            | Unlink this computer from your account                          |
| `connector --version`         | Show the installed version                                      |
| `connector --help`            | List every command                                              |

On Windows, Nerva Connector opens its own classic console window. Minimize it to keep the connection running
in the background. Click the Nerva icon next to the clock to reopen it. Right-click the icon to check for
updates, turn **Start when I sign in** on or off, or quit. You can also type `/quit` to stop the connector.

The console header shows the installed version. The screen also shows whether the computer is connected,
what Nexa is doing, which programs it started are still running, and the latest 100 completed requests
from this run. Press Tab or type `/activity` to
browse history. Use ↑/↓ to scroll line by line, Page Up/Page Down to move a page, and Home/End to jump
to the newest or oldest lines. In terminals that send arrow keys for mouse-wheel scrolling in full-screen
apps, the wheel scrolls the history too.

Type `/` to open the menu:

| Command         | What it does                                        |
| --------------- | --------------------------------------------------- |
| `/activity`     | Browse recent activity on this computer             |
| `/settings`     | Change the name, the folder or what Nexa can do     |
| `/mcp`          | Add, manage and test this computer’s MCP servers    |
| `/disable-host` | Turn off full computer access                       |
| `/reconnect`    | Connect again now                                   |
| `/startup`      | Windows: start in the background at sign-in, or not |
| `/update`       | Check for an update and install it automatically    |
| `/log`          | Why recent connections ended, and the log file      |
| `/system`       | This computer's processor, memory and graphics      |
| `/pair`         | Link the computer, if it is not linked              |
| `/logout`       | Unlink this computer from your account              |
| `/quit`         | Close the connector                                 |

## MCP

### Use an MCP server on a paired computer from Nexa

1. On the paired computer, enable **Full computer** access and open **`/mcp`** in the Connector.
2. Choose **Add server**, paste a server URL or MCP configuration, and press Enter. The paste field accepts `mcpServers`, `servers`, and `mcp.servers` catalogs, including JSONC comments and trailing commas. You can paste several entries together or add them one at a time, up to 64 per computer within 64 KiB. The first server opens straight to the paste field.
3. Select the server to **Test connection**, replace its configuration, enable or disable it, or remove it. A successful test lists the server's tools without calling them and shows the time of the check. The test waits as long as Nexa does: the entry's own `timeout` settings, otherwise 30 seconds to start and 120 seconds for the tool list, and the screen shows which step it is waiting on. A server that connects but lists no tools yet, such as Roblox Studio's bridge before Studio is signed in with a place open and its MCP server enabled, is reported as connected with that hint. A failed test says what went wrong: the program could not start (with the Windows reason), it exited with a code before answering, it did not answer a request in time, or it printed text that is not MCP. The last lines the program wrote to its error output appear under **Program output**.
4. In Nexa Chat, select this computer and ask Nexa to use the server by the name shown in `/mcp`.

The Connector saves entries on the paired computer. Nexa picks up a named entry when first discovering it and checks its saved configuration before subsequent calls. After you edit a server that is already in use, Nexa restarts it with the new configuration the next time it discovers the server. Disabling or removing a saved entry blocks new calls to that entry.

#### Import configuration directly in Nexa Chat

1. Install the server on the computer that runs Nerva Connector. Link the computer and enable **Full computer** in the connector.
2. In Nexa chat, ask **“Add this MCP configuration on `<computer name>`.”** Paste the server's MCP JSON. For stdio, use `command`, `args`, and any `cwd` and `env` the server needs. For Streamable HTTP, use `url` and optional `headers`. Add `type: "sse"` for a legacy SSE server or `type: "ws"` for a WebSocket server. Commands, paths, and URLs such as `http://127.0.0.1:8080/mcp` are resolved on the selected computer.
3. Ask Nexa to list the server's tools and make a read-only call to confirm it works. If you use two computers, repeat setup on each one. Name the computer whenever you ask Nexa to call an MCP tool.

For example, paste this configuration after selecting the computer running the server. Then ask **“List the tools in local-tools on that computer.”**

```json
{
    "mcpServers": {
        "local-tools": {
            "url": "http://127.0.0.1:8080/mcp"
        }
    }
}
```

You can paste OpenCode’s `mcp.servers` section directly, including command arrays, disabled servers, protocol preferences, and startup, catalog, and execution timeouts. Relative working directories use the selected workspace. For HTTP credentials already in the connector’s environment, use a header value such as `Bearer {env:MCP_TOKEN}`, `Bearer ${env:MCP_TOKEN}`, or `Bearer ${MCP_TOKEN}`. The connector expands the value when it sends the request.

Paste Zed's `context_servers` section with its outer braces. You can include `context_server_timeout` alongside it. Zed's timeout values are in seconds.

For Codex, paste the `[mcp_servers.<name>]` TOML tables into `/mcp`. Connector imports stdio commands, Streamable HTTP URLs, device environment headers, timeouts, and exact tool filters. Stdio programs inherit platform startup variables plus the names listed in `env_vars`, and `env` entries apply as literal overrides. Set credentials in the Connector's environment or sign in on the paired computer. Codex-specific settings such as remote executors, approval overrides, and header helper commands require a portable configuration.

For Gemini CLI, paste the `mcpServers` section with its outer braces. `httpUrl` selects Streamable HTTP. A plain `url` without a transport setting can also connect to a legacy SSE endpoint. For SSE with a paired OAuth sign-in, set `type` to `"sse"` to authorize the server's separate POST endpoint. Connector and Nexa apply `includeTools` and `excludeTools` by exact name, with exclusions taking precedence. Gemini's `trust` setting leaves Nexa's tool approvals in effect.

When pasting a GitHub Copilot configuration, keep its `tools` array. **Test connection**
counts the exact names selected by the array, including tools on later pages. Nexa exposes
only those names. Use `["*"]` for all tools and `[]` for zero tools.

For stdio servers, reference a token with `"env": { "TOOL_TOKEN": "${env:TOOL_TOKEN}" }` and set the variable in the environment that starts the Connector. Stdio launch and **Test connection** support `${NAME}`, `${NAME:-default}`, `${env:NAME}`, and `{env:NAME}`. Connector resolves the values on the paired computer. Use an updated Connector build for stdio references.

When importing a VS Code configuration with `${input:…}`, paste it into **`/mcp` → Add server** on the paired computer to answer `promptString` and `pickString` prompts. Typed answers are masked. The saved catalog holds references, and answers stay in the computer owner's private Connector state. Network inputs work with the configured server origin. Stdio inputs work with the saved launch and workspace. For a value supplied by an editor extension command, expose its result as an environment variable on the paired computer.

For a stdio server that uses VS Code's `envFile`, paste the configuration into `/mcp` on the paired computer. Use an absolute path or a path relative to the Connector's default workspace, such as `"${workspaceFolder}/.env"`. Connector loads the file on each new launch and applies any explicit `env` entries over it. The file and its values stay on this computer, so you can update the file without re-importing the server. Use **Test connection** to check that the configured program can start with those values.

In a stdio `env` map, numbers become strings and `null` removes a variable from the server process, including values inherited from the computer or loaded from `envFile`. Use an empty string to pass a defined, empty value. Explicit removals require Connector 0.1.36 or newer.

WebSocket entries use a `ws://` or `wss://` URL. Add `headers` for authentication and `protocols` if the server requires a WebSocket subprotocol. Each WebSocket text message carries one JSON-RPC object. Closing a connector MCP server closes its socket, and request cancellation uses MCP’s `notifications/cancelled` message.

On Windows, a standard stdio entry such as `"command": "npx"` can resolve its installed `.cmd` shim through the connector's PATH. For an explicit batch file in your workspace, use a path such as `.\mcp.bat`. For `cmd.exe /c` with a single absolute batch path, environment references are expanded on the paired computer and the path stays one argument. Use a native executable as the command when a batch script argument needs literal percent signs or double quotes.

For Roblox Studio, open Studio on the paired Windows or Mac computer and enable Studio as an MCP server under **Assistant → Manage MCP Servers**. Paste the JSON for that computer from the [Roblox Studio MCP guide](https://create.roblox.com/docs/studio/mcp) into `/mcp`. On Windows, the published `cmd.exe` entry resolves the batch file in the Connector's Windows profile, including paths with spaces. On Linux, use an MCP server with a Linux executable, or select a Windows or Mac connector to use Studio remotely.

### Sign in to an OAuth MCP server

On the paired computer, open **`/mcp` → Add server** and paste the server URL or configuration. Select the saved server, choose **Sign in with browser**, and approve access in your browser. If the browser does not open, paste the local address shown in the terminal into a browser on the same computer. Then choose **Test connection** to list its tools. In Nexa chat, select that computer and ask Nexa to use the server's tools. Nexa sees each saved server's name, transport and whether it is turned on without asking; it never receives the commands, addresses, headers or environment values from `/mcp`.

Connector imports public OAuth client settings from VS Code's `oauth.clientId` and Copilot CLI's `oauthClientId` and `oauthScopes`. **Sign in with browser** uses the imported settings. For a client registered with an exact loopback callback, add `redirectUri` to the `oauth` object or enter it under **Sign in with OAuth options**. The options screen also accepts `scope`, `clientId` or `clientMetadataUrl`, and `callbackPort` as an alternative to `redirectUri`. The connector stores the credential on this computer, refreshes it before requests, and clears it when you choose **Sign out**.

For a confidential client, put only the client ID and authentication method in the configuration. In the `oauth` object, use `clientAuth: "client_secret"` to select an advertised method automatically, or specify `client_secret_basic` or `client_secret_post`. Connector also imports Copilot CLI's `oauthPublicClient: false` setting. Confirm the issuer and token endpoint shown in `/mcp`, then enter the client secret in the masked field. The secret stays in the paired computer's protected credential store and is cleared on sign-out.

For a service account that uses the OAuth client credentials grant, set `grantType: "client_credentials"` in the `oauth` object, or import a Copilot CLI config with `oauthGrantType: "client_credentials"` and `oauthPublicClient: false`. Choose **Sign in with client credentials**. Connector requests and renews the token without opening a browser.

For command-line setup, run `nerva-connector mcp-auth login https://example.com/mcp` and open the printed link. On Windows, run the installed `node.exe` with the adjacent `nerva-connector.mjs` and append the same `mcp-auth login` arguments. The optional flags are `--scope`, `--client-id`, `--client-metadata-url`, `--callback-port`, and `--redirect-uri`. Set `"oauth": true` on the saved server to use this credential. Run `mcp-auth logout` with the same server URL to clear it.

### Use Nerva Connector as an MCP server in another client

Add this stdio entry to the MCP client on the computer you want to control. Set `command` to the absolute path to the executable and `--directory` to your working folder. The explicit access flag grants the client this OS user's computer access for the lifetime of the process.

```json
{
    "mcpServers": {
        "nerva_connector": {
            "command": "nexa",
            "args": [
                "connector",
                "host-mcp",
                "--full-computer-access",
                "--directory",
                "/absolute/work/folder"
            ]
        }
    }
}
```

For an npm installation, use the installed connector's `nexa` launcher from that package. For the desktop installer, use the following command and arguments:

| Platform | `command`                                                                    | `args`                                                                                                                                          |
| -------- | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Linux    | `~/.local/bin/connector` (or `~/.local/lib/nerva-connector/nerva-connector`) | `host-mcp --full-computer-access --directory /absolute/work/folder`                                                                             |
| macOS    | `/Applications/Nerva Connector.app/Contents/Resources/app/nerva-connector`   | `host-mcp --full-computer-access --directory /absolute/work/folder`                                                                             |
| Windows  | `node.exe` in the Nerva Connector installation folder                        | Absolute path to the adjacent `nerva-connector.mjs`, then `host-mcp --full-computer-access --directory` and the absolute Windows working folder |

Expand `~` and environment variables to absolute paths in JSON. Enter each argument as its own array item, including paths containing spaces. Start the MCP client and use its tool list to confirm the connection. The connector serves tools over MCP `2026-07-28` and supports the earlier `initialize` handshake for existing clients.

## Update

- **Windows:** updates install by themselves. Nerva Connector checks at startup and every hour, installs a new
  version and starts again, keeping this computer's link and settings. Right-click its icon and choose **Check for
  updates**, or type `/update`, to check now. The result appears where you requested it. If an older installer has
  a TLS error in `supervisor.log`, run the current setup file once to repair the updater.
- **On request:** Nerva can ask an installed connector to run this same check now, for example when the server needs a
  newer connector. The request names no version and no address. One request an hour counts, and none in the first hour
  after the connector started. You see it only when it installs an update.
- **While work runs:** an update that is ready waits until nothing runs on this computer: no program, file
  operation, web request or call to an MCP server. An open terminal counts while a program runs in it or its shell
  works, and for at least ten seconds after. A shell command that only waits without starting a program, such as
  `Start-Sleep` in PowerShell, cannot be told from an empty prompt, so an update can end it. The same holds for a
  transfer inside the shell itself, such as `Invoke-WebRequest`, that receives nothing for that long. The connector
  shows that the update is ready; type `/update` to install it at once, which stops the running work.
  Work that never ends keeps the update waiting until you do, or until the connector starts again.
- **macOS and Linux:** current desktop installers check after one minute and every hour while the connector
  is open. Use `/update` to check now. They verify the publisher's signature, download in the background, then
  restart the connector on the newer version. Custom installation locations are preserved. A failed installation
  restores the previous program; your account link, permissions and history remain separate.

Older Mac and Linux packages need one manual installation of the current package to enable automatic updates.
On macOS, quit the connector and replace the app from the disk image. On Linux, close it and run the newer
installer with the same `--destination`, if customized. Install the Mac app on your writable local disk first;
an app opened directly from its read-only disk image cannot update itself.

## Uninstall

To remove the computer from your account as well, open the connector and type `/logout` first.

- **Windows:** Settings → Apps → Installed apps → **Nerva Connector** → Uninstall. The link and settings stay in
  `%LOCALAPPDATA%\Nerva\Connector`; delete that folder to remove them.
- **macOS:** delete **Nerva Connector.app**.
- **Linux:** on a server, run `connector headless remove` first. Then delete the installed program folder (`~/.local/lib/nerva-connector` by default),
  `~/.local/share/applications/nerva-connector.desktop` and the `~/.local/bin/connector` command.

On macOS and Linux, the account link and settings stay in `~/.local/share/nerva-connector`.

## Troubleshooting

**A computer action failed or an app did not open.** Nexa receives the connector's own reason with each failed
operation, such as a missing window target or a rejected launch, and can read the recent connector log itself with
`connector_logs` wherever full computer access allows reading files; no extra approval is needed. That log is
redacted on this computer first: values that look like tokens, keys or passwords, and the environment and header
values of servers saved in `/mcp`, are replaced with `[redacted]`. Type `/log` to see the same lines here. Failed
native operations include their tool, failure reason and Windows error code when available. The log does not
include typed text or screenshot bytes.
An app is marked as opened only after its window is observed; missing, ambiguous and unconfirmed launches stay
explicit. Windows application lookup also checks Start menu shortcuts, App Paths and installed-package entries.
When the app is already running, Windows restores and focuses its existing window instead of starting a second
copy, and the result says `already-running`. A program that Windows refuses to start logs the refusing step and
its Windows error code, for example `Windows rejected process creation: CreateProcess: Win32 error 2`.
Windows types text one character about every 30 ms, so the target keeps up (Windows 11 Notepad scrambled
faster input); a line break is an Enter key press, and 2 KB takes about a minute. If the window, its focus or
a held key changes partway, typing stops and reports `keyboard-text-interrupted`.

**Screen snapshots ask for an updated approval.** Install the latest connector, then open `/settings`,
choose **Full computer** and approve the review. Updates that add computer tools need a new local approval;
your account link and activity history stay in place.

**It keeps disconnecting.** Type `/log` to see why. The full log is at:

- Windows: `%LOCALAPPDATA%\Nerva Connector\Logs\connection.log`
- macOS: `~/Library/Logs/Nerva Connector/connection.log`
- Linux: `~/.local/state/nerva-connector/connection.log`

**It can't sign in or keeps dropping right after connecting.** Check the computer's clock. On Windows open
Settings → Time & language → Date & time and click **Sync now**. A clock more than a few seconds off cannot sign in.

**Windows: it does not start, or an update did not install.** See
`%LOCALAPPDATA%\Nerva Connector\Logs\supervisor.log`, which records each start, stop and update. An update
replaces the installation folder, which fails while another program has that folder as its current directory.
Before 0.1.21 every application Nexa opened started there, so close those applications and choose **Check for
updates** again. From 0.1.21 the connector and the applications it opens start in your user profile folder.

**"Nerva Connector is already running on this computer".** Close the other connector window, or stop it in Task
Manager, and open it again.

**"Windows folder permissions block the connector".** The connector could not verify its protected storage.
When another account has write access along the Connector's `AppData\Local` storage path, the connector uses
a protected `%USERPROFILE%\.nerva-connector-state` directory and keeps using it on later starts.
It leaves the old directory and its files in place. If your pairing was saved there, pair once in the protected directory.

Startup also checks the former `%USERPROFILE%\\.local\\share\\nerva-connector` location for an existing
identity. Shared permissions on unrelated `.local` or `share` folders do not block startup when that
identity is absent. This check never reads or imports legacy credentials. An existing identity requires
explicit migration; inaccessible paths and junctions remain errors, and existing permissions are never rewritten.

The outer installation folder (`Nerva\Connector` or `.nerva-connector-state`) may have additional
read-only directory permissions, such as those reapplied by Codex's Windows sandbox. These permissions
can expose entry names and folder metadata, but do not grant access to file contents. Every state file
and child directory still requires protected user/SYSTEM-only permissions and is created without
inheriting the outer folder's grants. Extra create, write, delete, ownership or permission-changing
rights on the outer folder remain errors, as does extra read access on private files or child directories.

The connector names the rejected folder and how to fix it below this message, followed by its
`storageCheck`, which also appears in `%LOCALAPPDATA%\Nerva Connector\Logs\connection.log`. It identifies which
part of the path was rejected and which check failed. These Command Prompt commands show the permissions for the
default storage:

```bat
icacls "%LOCALAPPDATA%"
icacls "%USERPROFILE%\AppData"
icacls "%USERPROFILE%"
icacls "%LOCALAPPDATA%\Nerva"
icacls "%LOCALAPPDATA%\Nerva\Connector"
icacls "%USERPROFILE%\.nerva-connector-state"
```

Share the storage check and the relevant permissions with support or your Windows administrator. Keep the
existing Connector folder intact so that any saved pairing and credentials are preserved.

**"A local check stopped this computer's connector access".** A part of the connector that holds full-computer,
file or program access stopped itself because a storage write failed or the saved approval could not be read, was
changed or was removed. Programs it had started are stopped. The connector reloads its saved approval and history
by itself and reconnects; an operation that started but has no result is reported as interrupted and never runs
again. If the cause remains, the reload stops with its own explanation, such as a folder permission. A
`host-consent-check-failed` line in `connection.log` names what the full-computer approval check found and, for a
Windows storage refusal, its `storageCheck`.

**"The connector's Windows storage helper stopped".** The helper that guards the connector's private files exited
or stopped answering for 30 seconds. The connector starts a new one and reconnects by itself, and your saved pairing
and keys stay as they were. Time the connector's own event loop spent blocked (a `stall` line in `connection.log`)
does not count toward those 30 seconds. A `stall` line's `cpuMs` tells the two kinds of stall apart: close to
`blockedMs` means the connector was computing; near zero means it was not running at all, because the computer
slept, Windows suspended it, or its console window was waiting, as while text is selected in it. **"The compiled Windows helper could not start"** means the helper exited
before it answered at all. Check that .NET Framework 4.x is installed and that security software allows
`nerva-connector-state.exe`.

**Linux: Nexa can't see the screen.** Inline screenshots need an X11 session with `xdotool` and ImageMagick's
`import`; a Wayland desktop supports screenshots saved to files only.

**Nexa can look at one window.** On Windows, X11 and macOS, Nexa can capture a single application window
instead of the whole screen, by program name, window title or the active window, and list the open windows
first. On Windows and macOS the picture shows only that window even when other windows cover it; on X11 that needs
a compositing window manager. A minimized window must be restored first. On X11 this needs `xprop` and `xwininfo`
from x11-utils. Wayland supports whole-monitor capture only.

**Nexa can't see the screen on a Mac.** Allow **Screen Recording** and **Accessibility** for Terminal (see
[macOS](#macos)), then restart the connector.

## For developers

```sh
npm ci
npm run build     # build/nerva-connector.mjs and its helpers
npm test
npm run check     # typecheck, lint, format, build and tests
```

Building desktop installers, signed managed releases, the Windows update feed and running the connector as a Linux service
are covered in [DEPLOYMENT.md](DEPLOYMENT.md).
