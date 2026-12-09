# bambu-printer-mcp tools: cheat sheet

The `bambu-printer` server is [bambu-printer-mcp](https://github.com/DMontgomery40/bambu-printer-mcp) (GPL-2.0, by DMontgomery40), pinned by this skill. The server already has the printer's host, serial, access code, model, slicer and folders from `~/.vibe-engineering/printer.env`. **Don't pass `host`, `bambu_serial` or `bambu_token`.** Do pass `bambu_model` wherever a tool asks for it (the value is in `printer.env` as `BAMBU_MODEL`; `vibe.mjs doctor` shows it).

## Reading (safe any time)

| Tool | Use | Notes |
|---|---|---|
| `get_printer_status` | State (`IDLE`, `RUNNING`, `PAUSE`, `FINISH`, `FAILED`), progress, layer, time left, temperatures, AMS trays, `hms` alerts | Forces a fresh report first. The reply includes the full raw report (about 10 KB), so read the top-level fields. Right after a new job is sent, it may still show the previous job for a few seconds. `FAILED` stays until the next print starts. |
| `camera_snapshot` | One chamber-camera JPEG | **Always pass `save_path`** (workspace `snapshots/`) and open the saved file. The inline base64 copy is about 130 KB of text, which exceeds some agents' tool-output limits. A1/P1 use port 6000; X1/H2/P2S/X2D use RTSP on port 322, which needs ffmpeg and **LAN Only Liveview** turned on. Skips the stale buffered frame. |
| `get_printer_filaments` | Live AMS inventory, with the matching slicer filament profiles | Shows `match confidence`. AMS `remain: -1` means unknown, not empty. |
| `list_printer_files` | Files on the printer's storage | |
| `inspect_print_file` | Offline check of a sliced file: model, nozzles, materials, temperatures, plates | Needs `file_path` and `bambu_model`. `plate_index` is zero-based. It never contacts the printer. |
| `list_3mf_plates`, `list_3mf_plate_objects` | Plates and object ids in a 3MF | Use object ids for `skip_objects`. |
| `resolve_3mf_ams_slots` | Dry run of `auto_match_ams` | Run it before printing a multi-colour job. |
| `counterpart_print_record` | The flight record of a job this server sent | Firmware "finished" is not physical proof. |

## Making files

| Tool | Use | Notes |
|---|---|---|
| `slice_stl` | Slice an STL or 3MF with Bambu Studio's command line and the person's presets | `stl_path` and `bambu_model`. Returns a sliced 3MF. A failed slice stops before anything reaches the printer. `slicer-waiting-on-dialog` means Bambu Studio is waiting on a window. |
| `slice_with_template`, `save_template`, `list_templates`, `get_slice_settings` | Reuse slicing settings from a 3MF you sliced in the GUI | Templates live in the workspace `templates/`. A good way to keep supports, walls and infill consistent for similar parts. |
| `get_stl_info`, `scale_stl`, `rotate_stl`, `lay_flat`, `center_model`, `extend_stl_base`, `merge_vertices` | Fix or adjust meshes | Large STLs (>10 MB) use a lot of memory. |
| `counterpart_make_3mf` | Combine STLs into one multi-colour 3MF (one filament per part) | `parts: [{stl_path, name, filament}]`, `out_path`. |
| `cad_*` | The server's own build123d code-CAD engine (optional, about 1.5 GB on first `cad_setup`) | A fallback when SolidCraft can't make a shape. |

## Printing and control

| Tool | Use | Notes |
|---|---|---|
| `print_3mf` | Upload and start a sliced 3MF | `three_mf_path`, `bambu_model`, `plate_index` (zero-based), and `auto_match_ams: true` or `ams_slots: [..]` (one per filament in the file). An unsliced 3MF is auto-sliced first. On the X2D it uses the native route. A job that uses only the external spool needs `use_ams: false`. The tool waits up to 15 s for the printer to confirm `started`. "Unconfirmed" means check `get_printer_status` before trying again, because resending can print twice. |
| `print_3mf` options worth knowing | `timelapse: true` records the printer's own time-lapse (off by default, and it can't be turned on mid-print) | On the X2D it's stored internally and isn't reachable over FTPS. `vibe.mjs timelapse` records one from the camera into the workspace instead. |
| `pause_print`, `resume_print`, `cancel_print` | Control the running job | `cancel_print` works without checks. `resume_print` asks a person if the file can't be re-read. |
| `skip_objects` | Skip failed objects on a multi-object plate | `object_ids` from `list_3mf_plate_objects`. |
| `set_light` | Chamber light on/off (useful before a camera picture) | Harmless. |
| `set_temperature`, `set_fan_speed`, `set_print_speed`, `set_airduct_mode`, `set_ams_drying`, `clear_hms_errors`, `reread_ams_rfid` | Settings and recovery | **Only when the person asks for that action specifically** (safety rule 4). |
| `upload_file`, `upload_gcode`, `start_print_job`, `delete_printer_file` | Lower-level file and G-code routes | Prefer `print_3mf`. Don't delete files on the printer unless asked. |

## Things the server checks for you

- Before every print it inspects the final file and fresh printer reports. Model, nozzle diameter and type, materials and temperature limits must match, or it refuses.
- Fatal and serious HMS errors block printing, heating and resume. Clearing them asks a person.
- It cannot know whether the plate is clear. That's your camera check, plus the person's word.
