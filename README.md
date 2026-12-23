# LeadForge

A lead-generation CRM: it finds prospective companies and contacts, enriches them
from third-party data providers, scores them, and gives a sales team a place to
work them through to a closed deal.

It has three parts:

| Part | What it is | Lives in |
|---|---|---|
| **Backend** | Express REST API, Prisma over PostgreSQL, Redis for caching and jobs | `backend/` |
| **Frontend** | Next.js 16 (App Router) dashboard | `frontend/` |
| **Teams bot** | The same CRM, answered inside Microsoft Teams | `backend/src/services/teams/` |

Multi-tenant: every organisation's data is scoped by `organizationId`, and what a
person can see depends on their role — `super_admin`, `org_admin`, `manager` or
`sales_user`.

## Running it locally

**You need:** Node 20+, Docker (for PostgreSQL and Redis), and `npm`.

```bash
# 1. Backend
cd backend
cp .env.example .env          # then fill it in — see below
docker compose up -d postgres redis   # just the databases; the API runs below
npx prisma migrate deploy     # create the schema
npm run db:seed               # a first organisation and admin user
npm run dev                   # API on http://localhost:4000

# 2. Frontend, in a second terminal
cd frontend
cp .env.example .env
npm install
npm run dev                   # dashboard on http://localhost:3000
```

### The environment file

`backend/.env` is validated at startup by `src/config/env.js`, which refuses to
boot on anything it cannot make sense of and prints exactly what is wrong. The
only variable with no default is:

- **`DATABASE_URL`** — `postgresql://user:password@host:port/database`

`docker-compose.yml` sets `DATABASE_URL` and `REDIS_URL` for you. Everything else
(JWT secrets, SMTP, OpenAI, SignalHire, Apollo, SerpAPI) is described in
`.env.example`.

> **Never commit `.env`, and never commit an archive that contains one.** Both are
> in `.gitignore` for a reason — this repository is public.

## The commands you will use

**Backend** (`cd backend`)

| Command | Does |
|---|---|
| `npm run dev` | API with reload on change |
| `npm start` | API, plainly |
| `npm test` | Lead authorization suite — 65 assertions |
| `npm run test:integration` | Integration suite (needs a database) |
| `npm run db:migrate` | Create a migration from a schema change |
| `npm run db:studio` | Browse the database in a GUI |
| `npm run mcp` | The MCP server, for the Teams assistant |

**Frontend** (`cd frontend`)

| Command | Does |
|---|---|
| `npm run dev` | Dashboard with hot reload |
| `npm run build` | Production build |

## Finding your way around

```
backend/src/
  routes/        HTTP routes, one file per area
  controllers/   Request handling
  services/      Business logic — the part worth reading first
    teams/       The Microsoft Teams assistant
  middleware/    auth.js and rbac.js decide who may do what
  config/        env.js validates the environment at startup
  utils/         Logging, redaction, dates, Prisma client
  prisma/        schema.prisma — 25 models
frontend/src/
  app/           Next.js App Router pages
  components/    UI
  lib/           api.ts, types, permissions
scripts/         Ad-hoc tools — see scripts/README.md
```

**Two rules worth knowing before you change anything:**

1. **Every lead query is scoped.** `scopeLeadWhere` and `buildLeadScope`, both in
   `middleware/rbac.js`, decide what a user may see; `leads.service.js` applies
   them. Do not query `lead` directly without one — a forgotten `organizationId`
   is a cross-tenant data leak, and nothing will warn you.
2. **Permissions live in one place.** `middleware/rbac.js` on the backend. The
   Teams bot reuses those same predicates rather than keeping a second copy.

## Deploying

See `CI_CD.md` for the pipeline and `DEPLOY.md` for the server. `DEPLOY-TEAMS.md`
covers registering the Teams bot.

Deployment runs from the **`main_backup`** branch, not `main`.

## Other documents

| File | Covers |
|---|---|
| `CI_CD.md` | The deployment pipeline |
| `DEPLOY.md` | Putting it on a server |
| `DEPLOY-TEAMS.md` | Registering and hosting the Teams bot |
| `backend/QUICK_START.md` | Backend-only setup notes |
| `scripts/README.md` | The ad-hoc tools and what they touch |
