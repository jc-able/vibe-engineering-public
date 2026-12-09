# Printer models

Model codes come from Bambu Studio 02.09.02.62. `BAMBU_MODEL` is the value bambu-printer-mcp expects. `vibe.mjs discover` reads the code from the printer's network announcement.

| Printer | Code | `BAMBU_MODEL` | Camera | Print route |
|---|---|---|---|---|
| X1 Carbon / X1 | BL-P001 / BL-P002 | `x1c` | RTSP 322 (ffmpeg) | LAN MQTT + FTPS (native route optional) |
| X1E | C13 | `x1e` | RTSP 322 | LAN MQTT + FTPS |
| P1S / P1P | C12 / C11 | `p1s` / `p1p` | TCP 6000 | LAN MQTT + FTPS |
| P2S | N7 | `p2s` | RTSP 322 | LAN MQTT + FTPS |
| A1 / A1 mini | N2S / N1 | `a1` / `a1mini` | TCP 6000 | LAN MQTT + FTPS |
| H2D / H2D Pro / H2S / H2C | O1D / O1E / O1S / O1C2 | `h2d` / `h2dpro` / `h2s` / `h2c` | RTSP 322 | LAN MQTT + FTPS, with `ams_mapping2` for dual nozzles |
| X2D | N6 | `x2d` | RTSP 322 | **Native**: Bambu's networking plug-in through a locally built helper. Tested printing on firmware 01.01.00.80 with LAN Only + Developer Mode |
| A2L, H3C, P3C | N9, N10, N11 | none | | Status only in bambu-printer-mcp 1.1.108 |

## Connection modes

- **Cloud mode (default from the factory)**: Bambu Handy and cloud printing work. Local status reading and the camera work with the access code. Print commands from third-party software are refused: most models raise `HMS 0500-0500-0001-0007` on firmware 01.08.05+. **Tested on an X2D (firmware 01.01.00.80):** the native route fails with `native_print result=-26`, Bambu's signing error, because the printer wants commands signed with your Bambu account. Status, the camera and slicing all work in cloud mode; printing needs the next mode.
- **LAN Only Mode + Developer Mode**: full local control for third-party software. Bambu Handy and cloud features stop while it's on. Firmware updates go by SD card or USB stick. LAN Only alone isn't enough: tested on the X2D, printing still fails with `result=-26` until Developer Mode is on too.
  - **X1, P1, A1, P2S**: Settings → Network (WLAN) → LAN Only Mode on, then the Developer Mode switch below it.
  - **X2D (and the H2 series)**, per the X2D manual §7.3: menu icon → **Settings → LAN Only** to turn it on, then **tap "LAN Only" to open its page → Developer Mode (only for 3D printing)**. The Developer Mode switch is inside the LAN Only page, not next to it.
- **LAN Only Liveview**: a separate camera setting on X1, H2, P2 and X2 printers. It lets local software read the RTSP camera on port 322, and LAN Only Mode isn't required for it. Turn it on so agents can check the plate.

## X2D specifics

- `vibe.mjs install` compiles the helper from bambu-printer-mcp's source (macOS needs the Xcode command-line tools). It loads Bambu Studio's installed networking plug-in at runtime; the plug-in is never copied or redistributed. Rebuild after every bambu-printer-mcp upgrade (`install --force-runtime`).
- Jobs go to the SD card or USB stick when one is ready, so they can be reprinted from the printer; otherwise they go to internal storage.
- Two nozzles: give `ams_slots` for every filament the file declares, or `auto_match_ams: true`. External spools map to `254` (left) and `255` (right). A job using only an external spool needs `use_ams: false`.
- Bambu reports a hidden camera HMS code (`0500-0600-0002-0070`) after every boot. The server knows it's harmless and lets prints through.

## Finding the printer again

DHCP can change the printer's IP. `vibe.mjs discover` finds it again, and `vibe.mjs configure` updates the settings (it offers to keep the saved access code). A DHCP reservation in your router stops it from changing.
