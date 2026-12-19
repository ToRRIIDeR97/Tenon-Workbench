# Fork OpenCode's Electron desktop application

Status: accepted; its Electron host is superseded by ADR-014

Second Brain OS uses the pinned OpenCode Electron desktop application and its managed local server as the product base. Preserving OpenCode's original sessions, agents, terminal, file workflows, and UI avoids recreating the product in Tauri; the former React/Tauri application remains donor code while Second Brain features move into the fork.
