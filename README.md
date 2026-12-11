# Drawww

A Chrome extension for drawing on any web page with a touchscreen, stylus or mouse, while you **keep scrolling**. Each drawing stays pinned to the content you drew it on.

## Install

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and pick this folder.
3. Pin Drawww, then click its icon (or press **Alt+Shift+D**) on any page.

## Scrolling while drawing

| Input | What it does |
| --- | --- |
| One finger | Draws |
| Two fingers | Scroll, with momentum |
| Stylus | Draws. Once a stylus is seen, fingers switch to scrolling (toggle it under **Fingers**) |
| Mouse wheel / touchpad | Scrolls |
| Scrollbar, arrow keys, Space, PgUp/PgDn | Work as normal |

Drawings are tied to whatever scrolls under them: the page itself, or an inner scrolling panel (chat windows, doc viewers, sidebars). Strokes on the page live inside the document, so they move with the content without lagging. Strokes inside a panel follow that panel and are clipped to it.

Drawings are saved per page (URL) and come back when you revisit it, even with the toolbar closed.

## Toolbar and keys

- **Drawing / Browsing**: switch between drawing and using the page normally (**Esc** goes to browsing)
- Pen **P**, highlighter **H**, eraser **E** (a pen's eraser end works too)
- Undo **Ctrl+Z**, redo **Ctrl+Shift+Z** / **Ctrl+Y**
- Eye button: hide or show drawings. **Clear page**: tap twice
- Drag the dotted grip to move the toolbar

## Fonts

The UI uses Lalezar (wordmark), Reem Kufi (labels) and Tajawal, bundled under `fonts/` and licensed under the SIL Open Font License (see `fonts/licenses/`).

## Limits

Chrome does not let extensions run on `chrome://` pages, the Chrome Web Store, or the built-in PDF viewer.
