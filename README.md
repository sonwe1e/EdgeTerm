<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/logo-dark.png">
    <img src="docs/logo.png" alt="EdgeTerm" width="480">
  </picture>
</h1>

[简体中文](README.zh-CN.md)

EdgeTerm is a desktop terminal for local shells, SSH, Telnet and serial devices. It includes an SFTP/FTP file browser, a text editor and Git tools for local and SSH worktrees. This Windows distribution is maintained by sonwe1e and derives from [miskin’s EdgeTerm](https://github.com/miskin-lee/EdgeTerm).

## Install and update

Download the Windows x64 installer (`.exe`) or portable archive (`.zip`) and `SHA256SUMS.txt` from the same release. Run `Get-FileHash <file> -Algorithm SHA256` in PowerShell and compare the digest before opening the file. Windows may show a SmartScreen prompt for the unsigned installer. [Download EdgeTerm](https://github.com/sonwe1e/EdgeTerm/releases/latest)

For a portable upgrade, keep the `data` directory beside `EdgeTerm.exe`. It holds your configuration. Portable sessions keep passwords in memory for the current run. For manual upgrades, open **Help → Downloads and Updates…**. If you have version 1.2.8 or earlier, use this fork’s download link above because those builds point to upstream.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshot-dark.png">
  <img src="docs/screenshot-light.png" alt="EdgeTerm with a session tree, split terminals, file browser and Sender">
</picture>

## Getting started

1. Choose **Session → New Session…** (`Alt+N` on Windows). Select **Local Shell** for a terminal on this computer. For SSH, enter the host, user and authentication method. Choose **Connect** or **Save & connect** to open it, or **Save** to connect later from the Session panel.
2. Right-click a tab to split the workspace or choose **Move to Pane**. You can also drag tabs between panes. **View → Keyboard Shortcuts…** lists the current bindings.
3. Open **View → Filer Panel** (`Ctrl+Alt+→` on Windows) to browse the active session’s files. On Windows, `Ctrl+Shift+J` reveals the shell’s working directory when available. In a remote file view, drop local files to upload them. Use **Compare** in the dual-pane view to compare a local and a remote file.
4. Open **View → Sender Panel** (`Ctrl+Alt+↓` on Windows) for reusable commands and multiline scripts. Choose **Fixed** to review the connected terminals before sending or repeating. **All Sessions** includes new connections on later repeats. A fixed repeat continues with the panel hidden. Use **Stop repeat** in the status bar to end it.

For synchronized typing, choose **Session → Broadcast to Fixed Recipients…** and check each destination. A new tab cannot join midway. Switching source tabs, losing a recipient or starting a ZMODEM transfer on a selected terminal stops the broadcast. **Session → Broadcast Input** keeps the live behavior and includes newly connected shells. Click the broadcast indicator to stop. Already queued input may still arrive. Check each prompt before resuming, especially after a partial send.

## Working with several terminals

The status bar's millisecond reading is the recent median time from input to the next output. Background activity can arrive before the echo. The reading excludes screen drawing.

- Press `Ctrl+Shift+E` to search open sessions across panes. Enter a host and directory together to distinguish tabs on the same machine, or search for a detected tool such as Pi or OpenCode. Press Enter with an empty search to return to the previous session. **Needs review** filters for background completions, bells and connection errors.
- Press `Ctrl+Shift+U` to hide the side and bottom panels temporarily. Press it again to restore them. `Ctrl+Shift+Z` zooms the active pane or returns to the split layout. Use Command instead of Ctrl for these three shortcuts on macOS.
- In **View → Settings**, search by label or option. Press `↓` or Enter to focus the first result without changing it. Escape clears the search when the field has text. A second Escape closes the dialog.

## Common tasks

| Task | How to do it |
| --- | --- |
| Transfer several files over SFTP | Look up **SFTP channels** in Settings. The default is one channel. Set a limit of up to four to transfer files in parallel over one SSH connection. Single files still use one channel. |
| Resume a file transfer | Open **Transfers** in the status bar. Pause retains the partial file. After restarting the app, reconnect to the same server and resume the interrupted job. Clearing the recovery record leaves the partial file on disk. Tar folder uploads start with a new or empty destination. A retry that finds partially extracted files switches to per-file transfer. |
| Edit and commit | Open a text file in the built-in editor. In a local or SSH worktree, **View → Source Control** lets you review differences, stage files or hunks, and review staged changes before committing. Git must be on the worktree host’s `PATH`. Use the terminal for fetch, pull and push. |
| Work over SSH | Import hosts from `~/.ssh/config` or configure jump hosts in a saved session. The status bar opens **Resources** for the active host and **Tunnels** for local or remote TCP forwarding. Closing the owning tab stops its tunnels. |
| Keep a remote terminal running | Right-click a connected SSH tab and choose **Persistent Terminals…**. Create a terminal before starting Pi, OpenCode or another program. Reconnect the tab or select the session from the same account's menu. Closing a tab leaves the remote process running. Quit the program and type `exit` in its shell to end it. Requires remote tmux, uses a dedicated `tmux -L edgeterm` server and skips profile startup commands. A server reboot or process cleanup ends the session. |
| Back up settings | **Session → Export Data…** saves profiles, groups, Sender commands and preferences. The export contains host names and key paths. Supply credentials again after importing it on another machine. |

For the panel controls and shortcut tables, open [the bilingual tutorial](docs/tutorial.html) in a browser from a local copy of this repository.

## Development

From the repository root on Windows, run `./dev.ps1 doctor`, install locked dependencies with `npm ci`, then run `./dev.ps1 tauri:dev` to launch the desktop client. Development, diagnostics and release records are linked from the [documentation index (Chinese)](docs/README.md).

## License

EdgeTerm is licensed under the [GNU General Public License v3.0](LICENSE).

The interface icons are [Codicons](https://github.com/microsoft/vscode-codicons) by Microsoft, used under the Creative Commons Attribution 4.0 license.

The name “EdgeTerm” and its icon are not covered by the open-source license above. Copyright © 2026 miskin. All rights reserved.
