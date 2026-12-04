# Moving the Teams bot onto the server

Today the bot runs on a laptop through a dev tunnel, against a local Postgres,
while the web app runs on the VPS against its own database. That split is the
cause of nearly every confusing symptom: the bot and the website disagree,
invite links only work on one machine, and the bot dies when the laptop sleeps.

This runbook ends that. After it, there is **one database** and the bot runs on
the server.

Work through the steps in order. Each one has a check — do not move on until the
check passes.

---

## Placeholders used below

| Placeholder | Meaning | Example |
|---|---|---|
| `API_HOST` | public hostname for the backend | `api.lstconsultancy.com` |
| `APP_HOST` | public hostname for the frontend | `app.lstconsultancy.com` |
| `DB_NAME` | the database the server actually uses | found in step 2 |
| `VPS` | the server | `145.223.21.61` |

---

## Step 0 — Push the code

The server needs the `.net` / `.com` identity fix, which is currently only on
the laptop.

```bash
git add -A
git commit -m "Teams: match sibling company email domains"
git push origin prajwal
```

**Check:** `git status` is clean and the branch is pushed.

---

## Step 1 — HTTPS  ← the hard prerequisite

**Bot Framework refuses to call a plain `http://` endpoint.** The dev tunnel has
been working only because it provided HTTPS for free. The server has none.

### 1a. DNS

Point two A records at the VPS:

```
API_HOST   A   145.223.21.61
APP_HOST   A   145.223.21.61
```

> **No DNS access?** Use `sslip.io`, which resolves any IP-shaped hostname with
> no setup at all, and which Let's Encrypt will issue certificates for:
> `API_HOST = 145.223.21.61.sslip.io`. Fine for getting live today.

### 1b. Reverse proxy with automatic TLS

On the VPS, create `~/Caddyfile`:

```
APP_HOST {
    reverse_proxy localhost:3000
}
API_HOST {
    reverse_proxy localhost:4000
}
```

```bash
docker run -d --name caddy --restart unless-stopped --network host \
  -v ~/Caddyfile:/etc/caddy/Caddyfile \
  -v caddy_data:/data caddy:2

ufw allow 80 && ufw allow 443
```

**Check — this must succeed before going further:**

```bash
curl https://API_HOST/health
# -> {"status":"ok","timestamp":"...","env":"production"}
```

If it fails, stop here. Nothing after this works without it.

---

## Step 2 — Find the real database name

Do not assume. The compose default and the actual volume contents can differ,
and connecting to the wrong one is how the bot broke before.

```bash
cd ~/leadforge/backend
docker compose exec postgres psql -U postgres -l
```

Note the database that holds the real data — that is `DB_NAME`.

---

## Step 3 — Deploy the backend with Teams enabled

```bash
cd ~/leadforge && git pull
cd backend && nano .env
```

Set these:

```ini
TEAMS_BOT_ENABLED=true
MICROSOFT_APP_ID=dc0ad14d-4286-4d8f-8afb-a6595561e608
MICROSOFT_APP_PASSWORD=<same value as the laptop's .env>
MICROSOFT_APP_TENANT_ID=d17f990b-d0a8-46dc-9867-754ad3b664e4
MICROSOFT_APP_TYPE=SingleTenant

OPENAI_API_KEY=<same value as the laptop's .env>

FRONTEND_URL=https://APP_HOST
CORS_ORIGINS=https://APP_HOST

POSTGRES_DB=DB_NAME
```

`TEAMS_EMAIL_DOMAINS` can be left unset — it defaults to
`lstconsultancy.com,lstconsultancy.net`.

```bash
docker compose up -d --build
```

Prisma migrations run on startup, so the `microsoftId` column is created if the
database does not already have it.

**Check:**

```bash
docker compose logs backend | grep "Teams bot endpoint mounted"
# -> Teams bot endpoint mounted at /api/teams/messages
```

If that line is missing, `TEAMS_BOT_ENABLED` is not `true`.

---

## Step 4 — Rebuild the frontend against the new API URL

`NEXT_PUBLIC_API_URL` is compiled into the browser bundle, so this needs a
**rebuild**, not a restart.

```bash
cd ~/leadforge/frontend && nano .env
#   NEXT_PUBLIC_API_URL=https://API_HOST/api
docker compose up -d --build
```

**Check:** open `https://APP_HOST`, log in, and confirm leads load.

---

## Step 5 — Repoint Azure at the server

Azure Portal → Entra ID → your bot → **Configuration → Messaging endpoint**:

```
https://API_HOST/api/teams/messages
```

Save.

---

## Step 6 — Repackage and reinstall the Teams app

```bash
cd teams-app
./build.sh API_HOST
```

This bumps the version, rewrites `validDomains`, and keeps `botId` in sync with
`MICROSOFT_APP_ID`. Upload the regenerated `leadforge-teams.zip` in Teams.

> Teams keeps the old package unless the version number goes up, which
> `build.sh` handles automatically.

---

## Step 7 — Stand the laptop down

In the laptop's `backend/.env`:

```ini
TEAMS_BOT_ENABLED=false
```

Close the dev tunnel. Azure only has one messaging endpoint, so step 5 already
stopped traffic reaching the laptop — this just prevents confusion later.

---

## Step 8 — Everyone sends one message

Every `microsoftId` on the server is `NULL`, so each person links on their first
message. Nothing manual.

**Check** — on the server:

```bash
docker compose logs backend | grep "Linked Teams account"
```

One line per person as they link.

---

## Verifying the whole thing

```bash
# bot endpoint is reachable and rejects junk (400 is correct here)
curl -s -o /dev/null -w "%{http_code}\n" -X POST \
  -H "Content-Type: application/json" -d '{}' \
  https://API_HOST/api/teams/messages

# one database, and it is the one the web app uses
docker compose exec postgres psql -U postgres -d DB_NAME \
  -c 'SELECT count(*) AS users, count("microsoftId") AS linked FROM "User";'
```

Then, from Teams, ask the bot `show my leads` and confirm the answer matches
what `https://APP_HOST` shows for the same person. If those two agree, the split
is gone.

---

## Known issues worth fixing while you are in here

- **Rate limiter covers `/api/teams`.** `server.js` applies a 500-per-15-minute
  IP limit to all of `/api/`. Every Teams user arrives from the same Microsoft
  IP, so they share one bucket. Mount the limiter before `/api/teams` instead.
- **`list_people` and the Team page disagree.** The bot returns every active
  user in the organisation for an admin; the web Team page walks the
  `invitedById` / `managerId` tree. Same person, different answers. Pick one
  definition.
- **Gmail accounts can never use the bot.** An account whose email is not the
  person's Microsoft work address has no Entra identity to match, so the bot
  will always refuse it.

---

## Rollback

If something goes wrong, put the Azure messaging endpoint back to the dev tunnel
and set `TEAMS_BOT_ENABLED=true` on the laptop again. The server keeps running
the web app either way — the bot and the web app fail independently.
