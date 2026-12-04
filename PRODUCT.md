# Mail HQ

<!-- impeccable:product-schema 1 -->

## Platform

web

## Product Purpose

An email workspace for reading, organizing, composing, and sending mail across privately managed mailboxes. Mail HQ also provides scoped agent access, saved AI filters, a credential vault with a paired Chrome extension, and owner-only management of a connected public CDN.

## Capabilities and Constraints

- Preserve the desktop and tablet navigation/list/reader model. Phones show one mail pane at a time with a Back action.
- Keep mailbox isolation, safe HTML rendering, attachment handling, search, drafts, and existing infrastructure permissions intact.
- The current app uses React, vinext, Cloudflare Workers, D1, and R2. Local UI fixtures must use synthetic data and must not contact production services.
- Sending provider acceptance is not a delivery guarantee. Autofill is not account registration or proof of login.

## Brand Commitments

The user explicitly chose to keep monochrome for the October 2026 redesign. Preserve Mail HQ, bundled Geist typography, and familiar mail conventions.

## Product Principles

- Reading and triage remain the primary tasks; workspace administration is secondary.
- Preserve user-created work and make destructive actions deliberate.
- Explain failures where the user can correct them.
- Make compact interfaces usable with touch, keyboard, and assistive technology.

## Evidence on Hand

README.md and docs/ describe existing capabilities. The October 2026 UI review used current source and synthetic mailbox fixtures at 1440, 768, 390, and 320px. Production authentication and delivery were not part of that review.
