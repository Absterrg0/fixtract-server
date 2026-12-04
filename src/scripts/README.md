# Database scripts

Scripts for bootstrapping a fresh database, running one-off migrations, and operational maintenance.

Scripts are grouped by intent:

| Folder | Purpose |
|--------|---------|
| `seed/` | Safe bootstrap for a **new** production database |
| `dev/` | Local/staging demo data — **do not run on production** |
| `migrate/` | Historical schema/data migrations for **existing** databases |
| `fix/` | One-off repairs for known data/index issues |
| `maintenance/` | Ongoing ops tools (backfills, cleanup, user deletion) |

## Fresh production bootstrap

Point `MONGODB_URI` (or `MONGO_URI`) at the new database, then:

```bash
npm run seed:prod
```

This runs, in order:

1. `seed:csv` — imports the service catalog from CSV (**wipes** existing `ServiceConfiguration` rows)
2. `seed:admin` — creates the first admin user and loyalty defaults (skips if admin exists)
3. `seed:cms` — seeds published policy pages (requires an admin user)

Set `INITIAL_ADMIN_EMAIL`, `INITIAL_ADMIN_PASSWORD` (minimum 12 characters), and
`INITIAL_ADMIN_PHONE` before running the bootstrap. The seed has no default
credentials.

### Optional index fixes

Only needed if you see `E11000` duplicate-key errors on support chats or invoice sequences on a database that predates current Mongoose indexes:

```bash
npm run fix:conversation-indexes
npm run fix:invoice-sequence-indexes
```

## Development / staging only

```bash
npm run seed:admin-staff   # RBAC test staff (@fixtract.test, known password)
npm run seed:professionals # Demo professional accounts (deletes existing pros)
npm run seed:rfq-flow      # Hardcoded RFQ E2E project fixture
```

## Historical migrations

For databases upgraded from older schema versions. **Not needed** on a database created with current models + `seed:prod`.

```bash
npm run migrate:service-config-countries
npm run migrate:service-config-active-countries
npm run migrate:project-statuses
npm run migrate:preparation-duration
npm run migrate:professional-id-objectids
npm run migrate:professional-usernames    # supports --dry-run
npm run migrate:team-member-to-employee
npm run migrate:employee-fields-cleanup   # supports --dry-run
```

## One-off fixes

```bash
npm run fix:merge-solar
npm run fix:solar-service-names
npm run fix:stuck-milestone-quotes        # supports --dry-run
npm run fix:points-expiry                 # dry run by default; -- --apply to write
```

`fix:points-expiry` (optional): re-bases every points balance's expiry to
"last earning + Loyalty & Points → Expiry Months". Without it, balances keep
the date stored at their last earning until they earn again.

## Maintenance

```bash
npm run maintenance:backfill-project-geo    # DRY_RUN=1, GOOGLE_MAPS_API_KEY
npm run maintenance:backfill-translations   # DRY_RUN=1, SCOPE=cms|content, AZURE_TRANSLATOR_KEY
npm run maintenance:remove-pro-availability
npm run delete:user -- user@example.com
npm run upload:tutorial-videos -- ./videos  # AWS_* + S3_BUCKET_NAME; uploads the 8 wizard tutorial files
```

## Environment variables

Most scripts accept `MONGODB_URI` or `MONGO_URI`. A few scripts connect via `connectDB()` from `src/config/db.ts`, which reads the same env vars.

| Variable | Used by |
|----------|---------|
| `MONGODB_URI` / `MONGO_URI` | All scripts |
| `INITIAL_ADMIN_EMAIL` / `INITIAL_ADMIN_PASSWORD` / `INITIAL_ADMIN_PHONE` | `seed:admin`, `seed:prod` |
| `GOOGLE_MAPS_API_KEY` | `maintenance:backfill-project-geo` |
| `DRY_RUN` | `maintenance:backfill-project-geo`, `maintenance:backfill-translations` |
| `AZURE_TRANSLATOR_KEY` (+ optional `AZURE_TRANSLATOR_REGION`) / `SCOPE` | `maintenance:backfill-translations` |
| `GEOCODE_DELAY_MS` | `maintenance:backfill-project-geo` |
