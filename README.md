# Aurelstone website

Source for https://aurelstone.com.au, a single static page (`index.html`) plus `images/`.

## How publishing works
Cloudflare Pages is linked to this repository. Any commit to the `main` branch is published to aurelstone.com.au automatically within a minute or two.

## Editing
- Text and layout: `index.html`. Edit it on GitHub (pencil icon) or locally, then commit to `main`.
- Photos: `images/`. Product photos are renders and must keep their "Render" label.
- Live chat: loaded from `https://aurelstone.vercel.app/chat.js` (Grok-built, hosted separately on Vercel). Do not remove that script tag.
- Register form: posts to FormSubmit (formsubmit.co), which emails each enquiry to the owner Gmail.
- Upload page: `upload.html` (aurelstone.com.au/upload). Customers send drawings here (20 files, 500 MB in total). The backend is the Cloudflare Worker in `upload-worker/`: files go to the private R2 bucket `aurelstone-uploads`, the owner gets an email with a download link, and files are deleted after 90 days. Cloudflare Pages does not deploy the Worker; run `npx wrangler@4 deploy` in `upload-worker/` after changing it.
- Showroom address: placeholders are marked `<!-- ADDRESS -->` in `index.html`.

## Copy rules
No prices, certifications, ratings or "Australian made". No showroom address until confirmed. WPC decking and fencing: 20-year warranty. SPC: no warranty years. Fencing is DIY. Free delivery during launch (delivery, not product). Contact Luke 0431 873 900 or Joe 0405 527 839.
