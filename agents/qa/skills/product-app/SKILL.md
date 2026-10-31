---
name: product-app
description: "Use before testing the product web UI: startup checks, sign-in, canvas interactions, notes, groups, chat mentions and search."
---

# Testing the product UI

## Startup and sign-in

- Local startup counts as done when the selected route has loaded and a relevant control works. A blank page, spinner or framework error is not started.
- When a local app fails, keep the app runtime helper's job status with the logs before restarting; it tells a command exit from a memory kill. Factory saves job receipts in `diagnostics/app-runtime.json`.
- Confirm a fresh sign-in and a finished app bootstrap before relying on signed-in state.

## Finding controls

- Prefer roles, labels and accessible names.
- Depth-limited snapshots hide nested UI. Take a full or targeted role snapshot before calling a control missing.
- For canvas controls, look in the source for keyboard shortcuts before relying on context menus. Board search is Cmd+F on macOS and Ctrl+F elsewhere: send the whole chord with `browser_press_key` and confirm the product's search dialog opened.

## Pointer work

- Use `browser_mouse_move_xy` and `browser_mouse_drag_xy` for hover and drag targets whose centre is covered. Take coordinates from a current screenshot or element bounds, and measure again after zoom or layout changes.
- Test the outer resize band and each edge or corner the task names; a centre-to-centre `browser_drag` does not cover them.
- Never inject pointer events or edit the DOM to simulate an interaction.

## Notes and groups

- A focused note editor blocks dragging. Click away first, drag by the header or border, expand the group and drop the whole note inside the group's bounds.
- Confirm the note is really in the group before testing grouped sizing or reload persistence.

## Chat mentions

- Mentions list only sources connected to that chat on the canvas. Use a board you created (templates are view-only), add a source and a chat, and move them apart.
- Connect them with a stepped drag: `browser_mouse_move_xy` to the source's connection handle, `browser_mouse_down`, several `browser_mouse_move_xy` steps, a final move onto the chat's facing handle, then `browser_mouse_up`. `browser_drag` or a drop on the chat body does not create the edge.
- Confirm the edge in a snapshot (for example "Edge from source-4 to chat-4") before opening the picker.
