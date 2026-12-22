# Line Lite Team Portal (team.linelite.net)

The employee portal. It's a separate Cloudflare Worker (`linelite-team`) from the website, but it uses the same D1 database (`linelite-forms`). Its tables all start with `team_`.

## What employees can do

- **Log in** with their phone number and a PIN (4–8 digits) that an admin sets. After 5 wrong PINs they're locked out for 15 minutes. They stay logged in for 30 days.
- **Clock in and clock out** with one big button. GPS is saved with each punch. If the phone blocks location, the punch still saves and is flagged "No GPS" for admins.
- **My hours**: their shifts and totals, by week (Monday to Sunday, Indiana time).
- **Company**: company info (contacts, pay day, policies) and announcements.
- **Docs**: the handbook, policies, safety, training and forms they're allowed to see. Documents marked "must sign" ask each employee to confirm they read them, and the date is recorded.

- **Forms** (Docs → Fill out a form): Incident Report and HR Report, filled out right in the app, with photos on incident reports. Sending one counts as their signature, and they can see what they've sent.

## Reports and Dropbox

Submitted reports show up under Admin → **Reports**. Incident reports can be read by managers and admins. HR reports can only be read by admins. Whoever sent a report can always see it. Each report has a PDF download.

Each report is also filed in Dropbox as a PDF, with its photos, in its own folder:
- Incident: `/Line Lite CONCEPT/02 Line Lite Internal/Safety & Training/Incident Reports/<date> Incident Report - <name> (#id)/`
- HR: `/Line Lite CONCEPT/02 Line Lite Internal/HR & People/HR Reports/<date> HR Report - <name> (#id)/`

To use different folders, add the Worker variables `DROPBOX_INCIDENT_FOLDER` and `DROPBOX_HR_FOLDER`. If Dropbox is down or not connected, the report is still saved in the portal and shows **Try again**.

**One-time Dropbox setup**
1. Go to https://www.dropbox.com/developers/apps, sign in with the Line Lite Dropbox account, and choose **Create app** → **Scoped access** → **Full Dropbox**. Name it something like `Line Lite Portal`.
2. On the app's **Permissions** tab, check `files.content.write`, then **Submit**.
3. On the **Settings** tab, under **Redirect URIs**, add `https://team.linelite.net/admin/dropbox/callback`. Copy the **App key** and **App secret**.
4. In Cloudflare, go to `linelite-team` → Settings → Variables and Secrets and add two **Secrets**: `DROPBOX_APP_KEY` and `DROPBOX_APP_SECRET`.
5. In the portal, go to Admin → Reports → **Connect Dropbox**, then approve.

## Access levels

| | Field crew | Manager | Admin |
|---|---|---|---|
| Clock in/out, my hours, company info | ✓ | ✓ | ✓ |
| Docs marked "Everyone" | ✓ | ✓ | ✓ |
| Docs marked "Managers + admins" | | ✓ | ✓ |
| Docs marked "Admins only" | | | ✓ |
| Who's on the clock | | ✓ | ✓ |
| Applicants (job applications from linelite.net) | | ✓ | ✓ |
| Read submitted Incident reports | | ✓ | ✓ |
| Read submitted HR reports | | | ✓ |
| Timesheets, employees, uploading docs, company info, bid requests, subcontractors | | | ✓ |

Set someone's level under Admin → Employees → Access.

Add to home screen: team.linelite.net/install has step-by-step instructions for iPhone and Android, and the clock screen shows a reminder until it's installed. The home screen icon is the Line Lite logo.

## What admins can do (Admin tab)

- **Who's on**: who's clocked in right now, since when, and a map link. Shifts open longer than 14 hours are flagged "Forgot to clock out?".
- **Timesheets**: hours per employee per day for any week, plus **Download CSV** for payroll. Tap a name to see each shift with its GPS, fix a punch, void a shift, or add a missed shift. Every change needs a reason and is kept in that employee's change log (who changed it, when, before and after). Overlapping shifts are blocked.
- **Employees**: add people, reset PINs, give admin access, or set someone inactive (they're logged out right away and can't log in).
- **Docs**: upload files up to 10 MB (PDF, Word, Excel, PowerPoint, text, photos), choose who can see each one (Everyone, Managers + admins, or Admins only; change it any time from the list), and see who has or hasn't signed.
- **Company info**: edit the info page and post announcements.
- **Applicants**, **Bid requests** and **Subcontractors** (searchable): the submissions from the forms on linelite.net, with resume downloads, favorites and CSV export. Same data as linelite.net/admin, which still works.

## One-time setup in Cloudflare

1. **Create the Worker from this repo:** Workers & Pages → Create → Import a repository → `Jimmyd2102/LineLite-Site-`.
   - Project name: `linelite-team`
   - **Root directory: `portal`** (this is what makes it the portal and not the website)
   - Build command: leave empty. Deploy command: `npx wrangler deploy`
   - Optional: under Build watch paths, set include to `portal/*` so website edits don't redeploy the portal.
2. **Add the setup password:** `linelite-team` → Settings → Variables and Secrets → Add → type **Secret**, name `ADMIN_PASSWORD`. Using the same password as the website admin is fine.
3. **Deploy.** The first deploy creates `team.linelite.net` automatically (DNS + certificate), since linelite.net is already on Cloudflare. Google Workspace email isn't touched.
4. **Create your admin account:** go to https://team.linelite.net. It sends you to the one-time setup page. Enter the `ADMIN_PASSWORD`, your name, phone, and a PIN. After that the setup page is gone for good.
5. **Add employees** under Admin → Employees. Right after you add someone (or reset their PIN), an invite appears with their PIN in it. Tap **Text invite** to open a text to them with the message filled in, or **Copy message** to paste it anywhere. The invite links to team.linelite.net/install, which shows iPhone and Android steps for adding the app to their home screen.

## Running it locally

```
cd portal
npm install
echo 'ADMIN_PASSWORD="anything"' > .dev.vars
npx wrangler dev --local-protocol https
```

Then open the https://localhost address it prints and accept the certificate warning. It uses a local copy of the database.

## Notes

- Times are stored in UTC and shown in Indiana time (America/Indiana/Indianapolis).
- A shift counts toward the day it started, even if it runs past midnight.
- Files are stored in D1 as base64 pieces (same as resumes on the website), so no R2 setup is needed. If the document library gets large (hundreds of MB), move files to R2.
