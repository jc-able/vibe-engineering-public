# Designing parts with SolidCraft

[SolidCraft](https://github.com/tangency-labs/solidcraft) is an open-source parametric CAD application written in Rust (MIT/Apache-2.0, by Tangency Labs). The `solidcraft` server is `solidcraft-cli mcp --allow-path <workspace>`.

- **Headless** (the default when the app isn't open): an in-process design session with no window.
- **Live**: the same server drives the desktop app, so the person can watch and edit. That needs the app to accept agents: run `node ~/.vibe-engineering/bin/vibe.mjs live` (it opens SolidCraft with `--control 27878`), or turn on **Preferences → Assistant → Agents through MCP → Let AI agents connect** (off for a new install). The server moves into the window on its next call only if it hasn't built anything yet; otherwise restart it. `lsof -nP -iTCP:27878` shows an ESTABLISHED connection when it's bridged.

SolidCraft does not slice. It makes the shape. Slicing is `slice_stl` on the `bambu-printer` server.

## Start every design the same way

1. Call `skill_reference` with `{"skill": "solidcraft-modeling"}`. It returns SolidCraft's own modeling guide, which matches the installed version. Use `solidcraft-editing` to change an existing design, `solidcraft-checking` for extra checks, `solidcraft-mechanisms` for assemblies, and `solidcraft-sheetmetal` for sheet metal.
2. Find commands with `find_commands` (`{"query": "fillet edges"}`) and run one with `call_command`. Run several steps in one `batch` (rolls back on error by default).
3. Check numbers with `measure` and look at the part with `screenshot` before saying it's done.

## Saving and exporting

The server can write **only inside the workspace** (`workspace_info` → `models`). Use one folder per part:

```
~/VibeEngineering/models/headphone-hook/
  headphone-hook.sc    ← the editable design (save it)
  headphone-hook.stl   ← one-material print (export)
  headphone-hook.3mf   ← multi-body or multi-material print (export)
```

- First mark the face it prints on: `body.print_face {"body": "Part", "point": [x, y, z]}` with a point on that flat face.
- `save` with `{"path": ".../headphone-hook.sc"}` (a `batch` step).
- Export through `execute` so the part lies on its print face: `{"command": "execute", "params": {"command": "file.export", "params": {"path": ".../headphone-hook.stl", "lay_on_print_faces": true, "quality": "fine"}}}`. Formats include `step`, `3mf`, `stl`, `obj` and `glb`. Warnings about triangle angles are mesh-quality notes, harmless for printing.
- Give `batch` an `expect` (`volume_mm3`, `bbox`, `bodies`) with numbers you worked out beforehand. A mismatch is the fastest way to catch a cut that missed or a join that didn't touch.
- Exporting also works from a shell: `solidcraft-cli run script.json --out part.stl` runs a JSON command script headless.

A minimal batch (a 20 mm cube):

```json
{"commands": [{"command": "solid.box", "params": {"width": "20 mm", "length": "20 mm", "height": "20 mm", "body_name": "Cube"}}]}
```

## Design for printing on a Bambu printer

- **Orientation**: model the part so its largest flat face can sit on the bed. Avoid needing supports where possible.
- **Overhangs**: keep them under 45°. Use chamfers rather than fillets on downward-facing edges.
- **Walls**: at least 1.6 mm (four 0.4 mm lines); 2–3 mm for parts that carry load.
- **Holes**: model them 0.2–0.4 mm larger than the screw or pin. Horizontal holes print slightly undersized and oval.
- **Fits**: 0.2 mm clearance for a sliding fit and 0.1 mm for a press fit (test with a small coupon first).
- **Threads**: printable down to about M6 with modelled threads. For smaller screws, use heat-set inserts or self-tapping holes.
- **Text**: at least 0.6 mm deep or raised, with a 5 mm minimum letter height.
- **Size**: check against the printer's build volume (X2D, H2D and similar are much larger than the A1 mini). Split big parts.
- **Strength**: layers are weakest when pulled apart. Orient the part so the load runs along the layers.

## When SolidCraft isn't the right tool

- **Organic shapes** (figurines, characters, sculpted forms): use a mesh model (Blender, AI mesh generators) or an existing model, not parametric CAD.
- **A shape SolidCraft fails on**: the `bambu-printer` server's own `cad_run` engine (build123d) is a fallback. It needs a one-time `cad_setup` with `install: true` (about 1.5 GB).
- **Editing an existing STL**: there's no history to edit. Use the mesh tools (`scale_stl`, `lay_flat`) or remodel the part.
