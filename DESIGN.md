---
name: Mail HQ
description: A monochrome mail workspace with compact triage and a readable document.
colors:
  ink: "#171717"
  paper: "#fff"
  sidebar: "#f4f4f4"
  list: "#fafafa"
  muted: "#666"
  line: "#e4e4e4"
  input-line: "#d9d9d9"
  hover: "#ebebeb"
  accent-hover: "#333"
  focus: "#404040"
  selected-navigation: "#e3e3e3"
  selected-message: "#eaeaea"
  selected-border: "#d5d5d5"
  success: "#0a7f45"
  warning: "#a35200"
  danger: "#e00000"
typography:
  headline:
    fontFamily: "Geist, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"
    fontSize: "28px"
    fontWeight: 550
    lineHeight: 1.3
    letterSpacing: "-0.7px"
  title:
    fontFamily: "Geist, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"
    fontSize: "24px"
    fontWeight: 600
    letterSpacing: "-0.6px"
  body:
    fontFamily: "Geist, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"
    fontSize: "15px"
    fontWeight: 400
    lineHeight: 1.8
  label:
    fontFamily: "Geist, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"
    fontSize: "13px"
    fontWeight: 500
  metadata:
    fontFamily: "Geist, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"
    fontSize: "11px"
    fontWeight: 400
    lineHeight: 1.5
  code:
    fontFamily: "'Geist Mono', ui-monospace, monospace"
    fontSize: "12px"
    lineHeight: 1.6
rounded:
  sm: "4px"
  md: "6px"
  lg: "8px"
  mail-control: "7px"
  compact-panel: "10px"
  panel: "12px"
  frame: "14px"
  chip: "20px"
  circle: "50%"
spacing:
  xs: "4px"
  sm: "8px"
  control: "12px"
  md: "16px"
  content: "20px"
  lg: "24px"
  xl: "32px"
  section: "40px"
  page: "48px"
components:
  button-primary:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.paper}"
    rounded: "{rounded.md}"
    padding: "8px 16px"
    height: "36px"
  button-primary-mail:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.paper}"
    rounded: "{rounded.mail-control}"
    padding: "8px 16px"
    height: "36px"
  button-primary-mail-hover:
    backgroundColor: "{colors.accent-hover}"
  button-outline:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    padding: "8px 16px"
    height: "36px"
  button-ghost:
    backgroundColor: "transparent"
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    padding: "8px 16px"
    height: "36px"
  inbox-search:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
    rounded: "{rounded.mail-control}"
    padding: "0 10px"
    height: "36px"
  navigation-active:
    backgroundColor: "{colors.selected-navigation}"
    textColor: "{colors.ink}"
    typography: "{typography.label}"
    rounded: "{rounded.mail-control}"
    padding: "0 10px"
    height: "36px"
  example-chip:
    backgroundColor: "transparent"
    textColor: "{colors.muted}"
    rounded: "{rounded.chip}"
    padding: "6px 10px"
  ai-panel:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
    rounded: "{rounded.panel}"
    padding: "24px"
  message-selected:
    backgroundColor: "{colors.selected-message}"
    textColor: "{colors.ink}"
    rounded: "{rounded.lg}"
    padding: "12px 11px"
  composer-field:
    backgroundColor: "transparent"
    textColor: "{colors.ink}"
    height: "46px"
---

# Design System: Mail HQ

## Overview

**Creative North Star: "Monochrome mail workspace"**

Mail HQ uses neutral gray navigation, a compact message list, a white reading document, and charcoal actions. The user confirmed monochrome for the October 2026 redesign. Bundled Geist and familiar mail controls carry the hierarchy.

Mail surfaces use density for scanning and space for reading. AI filters, Vault, and composer reuse the neutral palette and restrained borders, with their own form and navigation patterns.

**Key Characteristics:**

- Neutral surfaces with charcoal actions and explicit selected states.
- Compact sender, subject, preview, and date hierarchy beside a generous document.
- Persistent desktop/tablet panes and one phone pane with Back.
- Local sender initials, explicit touch selection, and visible keyboard focus.

This record was manually extracted from the implemented source after the redesign. `app/globals.css` owns shared primitives and legacy base rules; `app/mail-workspace.css` owns the scoped mail, modal, and Vault treatments; `app/ai-workspace.css` owns AI variants. The sidecar extends these tokens. Impeccable engine 0.1.15 was unavailable; this is not engine-generated documentation.

The finish review inspected 16 synthetic-component captures across 1440×900, 768×1024, 390×844, and 320×844; the implementation pass recaptured the set after correcting the active badge. Build, typecheck, and 314 tests passed after that correction. Live Cloudflare integration was not verified. Full error and long-content states have DOM tests, without screenshot coverage.

## Colors

The main workspace is monochrome; existing semantic status colors communicate success, warning, or error.

**Primary:** Ink is the action fill, primary text, active navigation text and count, and unread AI marker. Accent-hover is the scoped mail primary hover. Focus is the visible outline and the mail/modal/AI text-selection fill.

**Neutral:** Paper is the document, fields, and dialogs. Sidebar is the navigation ground and quiet control fill; list is the desktop message-list ground. Muted carries secondary text, dates, and icons. Line separates surfaces; input-line frames editable fields. Hover supports neutral interaction feedback. Selected-navigation is the sidebar highlight; selected-message and selected-border anchor the opened message in the list. Phones use paper behind the list.

**Semantic status:** Success, warning, and danger remain available for their existing status and destructive-action roles. They are not navigation or selection accents. There is no secondary or tertiary decorative palette.

**The Selected State Rule.** Keep selected text legible on its neutral fill; active sidebar counts use Ink alongside the active label.

## Typography

Geist is bundled as a variable font (weights 100–900), with native sans-serif fallbacks. Geist Mono is bundled for code, endpoints, and keyboard hints. Most mail metadata deliberately stays in Geist with tabular numerals.

The frontmatter headline describes the reader subject. It becomes 25px within a reader container at or below 580px and 24px on phones. Vault uses a 28px, 600-weight heading; AI uses 28px, 550-weight type with 1.2 leading. Both become 26px at their respective phone breakpoints. The inbox title uses the title role, 22px on tablets and 26px on phones.

List sender and subject text is 13px; unread sender weight is 600 and unread subject weight is 550. Preview text is 12px, one line on desktop and up to two on phones. The body role applies to plain-text reading, capped at 72ch; received HTML retains its safely rendered content styling. Composer text uses 14px with 1.8 leading. UI labels and metadata span 11–14px according to role. Phone search and editable AI fields use 16px text.

## Layout

The mail shell fills 100dvh. Desktop navigation is 224px expanded or 56px collapsed. The default is expanded from 1100px; below that it starts collapsed unless a saved preference overrides it. An older 768–1023px rule sets expanded navigation to 196px; its collapsed rail stays 56px. Phone navigation opens in an 18rem sheet.

The desktop workspace has a 12px inset on the top, right, and bottom, a 14px frame radius, and a 48px topbar. The mail grid uses `minmax(340px, 34%) minmax(0, 1fr)`. At 768–1099px, the inset is 8px, the frame radius is 10px, and the grid is `minmax(248px, 39%) minmax(0, 1fr)`. The message list and reader scroll independently.

At 767px and below, the frame becomes flush, square, and full-height; only the list or reader is shown. Back restores the list and focus to the opened message. Reader position text is hidden; at 480px and below the read-state action moves into the mobile menu. At the reader's 580px container breakpoint, sender/date metadata reflows and document padding reduces. Document padding is 32px 36px 48px normally, 26px 24px 40px in the compact container, and 22px 20px 32px on phones. The reading document is capped at 820px.

Mail controls use close 4–12px gaps, 16–24px local padding, and larger reading margins. List rows have an 88px minimum on desktop and 92px on phones. Touch selection applies at 767px and below or whenever hover is unavailable or the pointer is coarse. Select/Done exposes checkboxes in place of sender initials. Phone controls wrap as needed, including the narrow 320px selection toolbar.

AI has a 64px header, 248px sidebar, and a main region capped at 1060px with 48px side padding. At 900px and below its sidebar becomes 208px, main padding becomes 32px 24px, and paired fields stack. At 640px and below the sidebar moves above the editor, saved filters scroll horizontally, and main side padding becomes 16px. This AI breakpoint does not change the mail pane breakpoint.

Vault content is capped at 980px with 36px 40px page padding, reducing to 24px 20px at 767px and below. The wide composer is capped at 740×680px with viewport allowances of 48px horizontally and 64px vertically; at 767px and below its allowances become 16px and 24px.

## Elevation & Depth

Tonal surfaces and thin separators define the workspace. The mail frame, selected rows, primary actions, and AI panels have no decorative shadow. Inbox segmented tabs retain a small active shadow (`0 1px 2px #0000000a`). Scoped modal content uses `0 20px 70px #00000033`; mail toasts use `0 8px 32px #00000026`. Dialog overlays dim the background with black at 45% opacity.

**The Quiet Surface Rule.** Use surface tone and separators for resting workspace structure; preserve stronger elevation for overlays.

## Shapes

Shared controls use the md radius. Mail primary buttons, search, and navigation use mail-control; message rows and the brand mark use lg. Larger containers use panel or frame; toasts and compact frames use compact-panel. AI example chips use the chip radius, while sender initials use circle. Vault navigation is a flat underline treatment. Borders are usually 1px; active Vault tabs use a 2px underline. Retain these scoped differences rather than imposing a single radius everywhere.

## Components

**Buttons.** Shared Button supports default, destructive, outline, secondary, ghost, and link variants. Default shared buttons are 36px high with 14px medium text and md corners; icon-bearing buttons reduce side padding from 16px to 12px. Small and icon variants have their own sizes. Shared primary hover uses the library's 90% primary fill; the mail-scoped primary uses accent-hover and mail-control corners. Sidebar Compose is 40px high. Outline and ghost variants use neutral hover. Disabled Button opacity is 50%; AI-scoped buttons use 60%.

**Fields.** Shared inputs have a 1px input-line border, md corners, and a 36px height. Inbox search is a distinct mail-control wrapper, 36px high on desktop and 42px on phones, with a 2px focus-within outline offset by 2px. Composer fields use underlined rows and borderless inputs; the rich editor marks keyboard focus with an inset 2px line. AI textareas use md corners, 10px 12px padding, and a 116px minimum height.

**Navigation and filters.** Mail navigation is 36px high, 13px text, with muted icons and Ink for the active label, icon, and count. Mobile navigation is at least 40px high. Inbox All/Unread uses a neutral segmented control with a white active tab. Vault uses full-width underline tabs. AI saved filters use rounded neutral rows; its example chips use a thin border, muted text, and neutral hover.

**Message rows.** Date groups precede rows. Sender initials are generated locally, with no remote identity image request. Hover, keyboard focus within a row, or checked state replaces its avatar with a checkbox on desktop. Touch uses the explicit Select/Done mode. The opened message keeps its neutral selected fill and border; checked rows use Sidebar. Preserve sender/subject emphasis, tabular dates, preview truncation, and accessible names on icon actions.

**Panels and overlays.** AI editor/results panels use paper, a 1px line border, panel corners, and 24px padding (18px on AI phones). Vault mixes bordered sections with flatter onboarding and status separators; it is not uniformly card-based. Scoped modals use frame corners and a divided header; the composer footer uses list tone. Keep operation errors inside the dialog where the user can respond, and keep attachment-copy and save/discard states explicit.

**Focus and motion.** The global keyboard outline is 2px with a 3px offset; library controls also supply their own focus ring. Preserve named shortcuts: C compose, / search, J/K message navigation, E archive, R reply, F forward, S star, ? help, and Command/Control+K commands. Editing and modal contexts suppress mail shortcuts. Reader entry uses 150ms ease-out with a 3px shift, only when reduced motion is not requested; row feedback is 120ms. The reduced-motion rule disables mail, sidebar, and dialog descendant transitions and animations.

## Do's and Don'ts

### Do:

- **Do** preserve monochrome workspace surfaces and charcoal primary actions.
- **Do** retain desktop/tablet navigation, list, and reader context; show one phone pane with Back.
- **Do** replace initials with checkboxes during touch selection and expose Select/Done.
- **Do** keep local initials, visible keyboard focus, responsive control wrapping, and reduced-motion support.
- **Do** apply shared tokens with the documented mail, AI, Vault, and composer variants.

### Don't:

- **Don't** reintroduce warm-paper, evergreen-action, or sage-selection guidance; the user chose monochrome.
- **Don't** use semantic status colors as decorative navigation or selection accents.
- **Don't** overlay touch checkboxes on visible sender initials or require hover to select mail.
- **Don't** flatten the reading document into the same density as the message list.
- **Don't** treat synthetic screenshots, DOM tests, or build checks as proof of live authentication or mail delivery.
