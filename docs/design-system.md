# Nook design system

> "Warm paper, soft ink, one clay accent."

Reference renders: `docs/design/01-landing.png`, `02-board-active.png`, `03-style-guide.png`, `04-board-empty.png`.
Core palette hex values come from the style guide. Sticky, participant and status colors were sampled from the render (accurate to ±2).

Implement these as CSS custom properties in `apps/web/src/styles/tokens.css` and as a TS export in `packages/shared/src/design.ts`. The canvas (Konva) needs raw values, so it reads them from there. **Never hard-code hex values elsewhere.**

## Color

### Core
| Token | Hex | Use |
|---|---|---|
| `--paper` | `#F6F1E9` | App background, canvas background |
| `--surface` | `#FFFDF9` | Cards, toolbars, inputs, top bar |
| `--line` | `#E6DDD0` | Borders, dividers, dot grid (dots at ~60% opacity) |
| `--muted-ink` | `#6B6158` | Secondary text, helper text, icons at rest |
| `--ink` | `#2A2420` | Primary text, shape strokes, dark button (Export) |
| `--clay` | `#B0502C` | Single accent: primary button, active tool, selection handles, "You" |
| `--on-accent` | `#FFFFFF` | Text and icons on clay, ink and participant-colored fills |

Clay is the **only** accent. Don't introduce other accent colors.

### Sticky notes
| Token | Hex |
|---|---|
| `--note-butter` | `#F8E4A5` (default) |
| `--note-peach` | `#F5CBB3` |
| `--note-sage` | `#CDDFC7` |
| `--note-sky` | `#CEDCE9` |

Notes have a soft drop shadow (`0 4px 12px rgba(42,36,32,.10)`) and may carry a tiny random rotation (±2°) when created. Text on notes is `--ink`.

### Participant colors
Deep, earthy tones, so white name tags stay readable. Assign them per session. **Never store them with the board.**
Order: `#B44E29` (self is always clay-ish "You"), `#4D7958` sage-green, `#3C6B9A` blue, `#885985` plum, `#8A6320` ochre. After that, cycle the list or derive more of similar lightness.

### Connection status pills
| State | Background | Dot | Text |
|---|---|---|---|
| Live | `#E2ECE1` | `#5E7B5F` | `#3F5A44` |
| Reconnecting | `#F6E6CD` | `#C58C25` | `#734811` |
| Offline | `#F6DBD4` | `#AD4225` | `#862F1A` |

Label text is a darker shade of the dot so it meets WCAG AA (≥ 4.5:1 on the pill background). Values sampled from `03-style-guide.png`.

## Typography
| Role | Font | Weight | Size |
|---|---|---|---|
| Display (landing hero, empty-state title) | Fraunces | 500 | 40–68px, tight leading (~1.05). The landing hero is 68px at desktop width, matching `01-landing.png` |
| Board title (top bar, canvas headings) | Fraunces | 500 | 19–34px |
| Body and notes | Inter | 400 | 15–18px |
| Labels and UI | Inter | 600 | 12–14px |
| Annotation accent ("the heart of it") | Fraunces italic | 500 | clay |

Load Fraunces and Inter yourself (`@fontsource-variable/fraunces`, `@fontsource-variable/inter`) so there are no third-party font requests at runtime.

## Shape and spacing
- Radius: inputs/buttons 10px, cards 16–20px, toolbars 16px, pills fully round, note corners 2px.
- Spacing scale: 4, 8, 12, 16, 24, 32, 48, 64.
- Borders: 1px `--line`. Shapes on the canvas use 2px `--ink` strokes with ~12px radius rectangles.
- Shadows are soft and warm (rgba of ink). Never use pure black shadows.

## Components (see 03-style-guide.png)
- **Primary button**: clay background, white Inter 600, 10px radius, trailing → arrow ("Enter the nook →").
- **Dark button**: ink background, white text ("Export ▾").
- **Secondary button**: surface background, 1px line border, ink text, optional leading icon ("Copy link").
- **Input**: surface, 1px line border, 10px radius, 16px text. Label above in Inter 600 13px. Helper text below in muted ink, with the dynamic part in ink bold ("Opens nook.app/b/**design-sync**").
- **Input error state**: reuses the Offline status tokens: border `--status-offline-dot`, message below the input in Inter 600 13px `--status-offline-text`, `aria-invalid` set and the message linked via `aria-describedby`.
- **Status pill**: see table above. Dot plus label.
- **Avatar stack**: 32px circles in participant colors with white initials, overlapping by −8px, followed by "N here" / "Just you so far" in muted ink.
- **Live cursor**: arrow pointer in the participant color, with a rounded name tag below-right (white Inter 600 12px on participant color).
- **Remote-editing badge**: "Omar is editing" tag above the object, plus a 2px outline in that participant's color.
- **Left tool rail**: vertical surface card, 16px radius. Tools in order: Select, Hand, Pen, Eraser, Text, Sticky, Rectangle, Arrow | divider | Undo, Redo. Active tool: clay rounded-square background with a white icon. Disabled: 40% opacity.
- **Contextual toolbar**: floating surface pill above the selection. Color swatches (selected one ringed in ink), divider, "Aa" font size, duplicate, delete.
- **Zoom control**: bottom-right surface card: − / 100% / + | fit-to-content.
- **Selection**: 1.5px clay outline with square white handles bordered in clay.
- **Canvas background**: paper with a dot grid (dot color `--line`, ~24px spacing, scales with zoom).

Icons: `lucide-react` at 18px, stroke 1.75.
