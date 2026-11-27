# Aurelstone website

Source for https://aurelstone.com.au, a single static page (`index.html`) plus `images/`.

## How publishing works
Netlify (site `aurelstone-site`) is linked to this repository. Any commit to the `main` branch is published to aurelstone.com.au automatically within a minute or two.

## Editing
- Text and layout: `index.html`. Edit it on GitHub (pencil icon) or locally, then commit to `main`.
- Photos: `images/`. Product photos are renders and must keep their "Render" label.
- Live chat: loaded from `https://aurelstone.vercel.app/chat.js` (Grok-built, hosted separately on Vercel). Do not remove that script tag.
- Register form: Netlify Forms (`data-netlify="true"`, form name `register`). Submissions email the owner.
- Showroom address: placeholders are marked `<!-- ADDRESS -->` in `index.html`.

## Copy rules
No prices, certifications, ratings or "Australian made". No showroom address until confirmed. WPC decking and fencing: 20-year warranty. SPC: no warranty years. Fencing is DIY. Free delivery during launch (delivery, not product). Contact Joe 0405 527 839.
