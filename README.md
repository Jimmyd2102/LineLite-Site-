# LineLite-Site

The linelite.net website. It runs on a Cloudflare Worker (`billowing-tooth-cf1a`) with static files and a D1 database for form submissions.

## What's in here

```
public/                 The website (plain HTML/CSS/JS, served as static files)
  index.html            Home page
  apply/                Job application form
  request-a-bid/        Client intake / bid request form
  subcontractors/       Subcontractor sign-up form
  privacy-policy/       Privacy policy
  css/site.css          All styles
  js/site.js            Menu, animations
  js/forms.js           Sends the forms to the API
  img/                  Photos + logo (already compressed for the web)
src/worker.js           Saves form submissions to D1, admin page, old-URL redirects
wrangler.jsonc          Cloudflare config (Worker name, D1 binding)
portal/                 Employee portal at team.linelite.net (separate Worker, see portal/README.md)
```

## Where submissions go

- All three forms save to the D1 database `linelite-forms` (tables `applications`, `bid_requests` and `subcontractors`). The tables are created automatically on the first submission.
- Resumes attached to applications (5 MB max) are saved in D1 too, in the `resume_chunks` table. Download them from the application's details on the admin page.
- View them at **https://linelite.net/admin**. Any username works; the password is the `ADMIN_PASSWORD` secret. There's a **Download CSV** button on each tab.
- Tap the star on a job application to favorite it, then use the **Favorites** button to show only those. Favorites are saved in D1 (`applications.favorite`), so everyone who logs in sees the same list.
- Optional email alerts: add a `RESEND_API_KEY` secret (free account at resend.com) and every submission is emailed to `NOTIFY_TO` (set in `wrangler.jsonc`, currently info@linelite.net) from `NOTIFY_FROM` (forms@linelite.net). linelite.net must be verified in Resend for that sender to work.

## One-time setup in Cloudflare

1. **Create the database:** Storage & Databases → D1 SQL Database → Create → name it `linelite-forms`. Its ID is already in `wrangler.jsonc`.
2. **Connect this repo:** Workers & Pages → `billowing-tooth-cf1a` → Settings → Build → Connect to Git → pick `Jimmyd2102/LineLite-Site-`, branch `main`. Leave the build command empty; deploy command is `npx wrangler deploy`.
3. **Set the admin password:** same Worker → Settings → Variables and Secrets → Add → type **Secret**, name `ADMIN_PASSWORD`.
4. Push to `main` (or retry the build). Every push to `main` now deploys the site automatically.

## Editing

- Change text or photos in `public/`, commit, push. Cloudflare redeploys in about a minute.
- Run it locally: `npm install`, then `npx wrangler dev` (uses a local copy of the database). Put `ADMIN_PASSWORD="anything"` in a `.dev.vars` file to try `/admin` locally.

## Swapping a service photo

Each service card has its own file in `public/img/services/` (e.g. `fiber-splicing.jpg`). To change one, upload a new photo on GitHub with the **exact same file name** into that folder (Add file → Upload files, inside `public/img/services`). Keep it around 1400px on the long side and under ~400 KB. The site updates on its own after the upload.
