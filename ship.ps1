# One copy-paste, both repos, right order.
#
#   C:\code\pharmacenter-quote\ship.ps1 "all: what changed"
#
# Run it from ANY directory -- that is the point. Every path below is
# absolute, resolved from where this script lives, so there is no `cd` to
# forget. Three deploys in one session were lost to being in the wrong folder,
# and one of them ran `supabase db push` inside a folder with no migrations
# directory, which made the CLI suggest a `migration repair --status reverted`
# over about fifty already-applied migrations. That command would have been
# catastrophic and was one paste away. A script that knows its own location
# cannot make that mistake.
#
# What it does, stopping at the first failure:
#   1. pharmacenter-db -- apply pending migrations to Supabase, then push
#   2. pharmacenter-quote -- deploy.ps1, which typechecks, gates, commits,
#      rebases, pushes, and lets Vercel build
#
# Schema first, always. The app reads tables the migration creates; the other
# order leaves a window where the page renders empty and looks broken.
#
# -Quick runs deploy.ps1's fast `tsc` path instead of a real `next build`.
# The default is the FULL build on purpose: `tsc` structurally cannot see
# Next's generated route props, so a new page or route can typecheck clean
# and still fail to build. Sixty seconds is cheaper than a red deployment.

param(
    # Fast path -- tsc only. Fine for a copy change; not for new routes.
    [switch] $Quick,
    # Skip the database phase entirely (no migrations in this change).
    [switch] $NoDb,
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]] $Message
)

$ErrorActionPreference = "Stop"

$quoteRoot = $PSScriptRoot
$dbRoot    = Join-Path (Split-Path $quoteRoot -Parent) "pharmacenter-db"

function Write-Phase([string] $text) {
    Write-Host ""
    Write-Host ("=== " + $text + " ") -ForegroundColor Cyan -NoNewline
    Write-Host ("=" * [Math]::Max(0, 60 - $text.Length)) -ForegroundColor Cyan
}
function Die([string] $text) {
    Write-Host ""
    Write-Host ("STOPPED: " + $text) -ForegroundColor Red
    exit 1
}

$msg = ($Message -join " ").Trim()
if (-not $msg) {
    $msg = (Read-Host "Commit message").Trim()
}
if (-not $msg) { Die "A commit message is required." }

# ---------------------------------------------------------------------------
# 1. Schema
# ---------------------------------------------------------------------------
if ($NoDb) {
    Write-Phase "Database -- skipped (-NoDb)"
} else {
    Write-Phase "Database -- pharmacenter-db"

    if (-not (Test-Path $dbRoot)) {
        Die "No pharmacenter-db beside this repo (looked in $dbRoot). Use -NoDb if this change has no migration."
    }
    # The guard that matters. `supabase db push` run anywhere else compares an
    # empty local migrations directory against the full remote history and
    # concludes the remote is wrong.
    $migrations = Join-Path $dbRoot "supabase\migrations"
    if (-not (Test-Path $migrations)) {
        Die "$migrations does not exist. Refusing to run supabase here -- this is exactly the state that makes the CLI suggest a destructive repair."
    }

    Push-Location $dbRoot
    try {
        $dirty = @(git --no-optional-locks status --porcelain)
        if ($dirty.Count -gt 0) {
            Write-Host "Uncommitted in pharmacenter-db:" -ForegroundColor Yellow
            $dirty | ForEach-Object { Write-Host ("  " + $_) -ForegroundColor Yellow }
            Write-Host ""
            Write-Host "A migration that is applied but never committed is how a schema stops being rebuildable from source control." -ForegroundColor Yellow
            $answer = Read-Host "Commit these as `"$msg`"? [y/N]"
            if ($answer -match '^(y|yes)$') {
                git add -A
                git commit -m $msg
                if ($LASTEXITCODE -ne 0) { Die "pharmacenter-db commit failed." }
            } else {
                Die "Commit or stash pharmacenter-db first, then run this again."
            }
        }

        Write-Host "Applying migrations..." -ForegroundColor Gray
        & npx supabase db push --remote
        if ($LASTEXITCODE -ne 0) {
            # The usual failure here is not bad SQL. Several chats write
            # migrations in parallel, so a file can be born with a timestamp
            # EARLIER than one already applied -- and the CLI refuses to
            # insert behind the last applied migration unless you say so.
            # Its own message tells you to rerun with --include-all; this is
            # that rerun, asked for rather than assumed, because the flag also
            # applies anything stale that was left lying in the folder.
            Write-Host ""
            Write-Host "The push refused. If it said migrations need to be INSERTED BEFORE the last one on remote," -ForegroundColor Yellow
            Write-Host "that is the out-of-order case: a file dated earlier than one already applied." -ForegroundColor Yellow
            Write-Host "Retrying with --include-all applies it, along with every other pending file listed above." -ForegroundColor Yellow
            Write-Host "Read that list first -- anything stale sitting in supabase/migrations goes up too." -ForegroundColor Yellow
            $answer = Read-Host "Retry with --include-all? [y/N]"
            if ($answer -match '^(y|yes)$') {
                & npx supabase db push --remote --include-all
                if ($LASTEXITCODE -ne 0) { Die "supabase db push failed again. Nothing has been deployed." }
            } else {
                Die "supabase db push failed. Nothing has been deployed."
            }
        }

        $ahead = @(git --no-optional-locks log --oneline "origin/main..HEAD")
        if ($ahead.Count -gt 0) {
            Write-Host ("Pushing " + $ahead.Count + " commit(s) to GitHub...") -ForegroundColor Gray
            git push
            if ($LASTEXITCODE -ne 0) { Die "pharmacenter-db push failed." }
        } else {
            Write-Host "pharmacenter-db is already up to date with origin." -ForegroundColor Gray
        }
    } finally {
        Pop-Location
    }
}

# ---------------------------------------------------------------------------
# 2. App
# ---------------------------------------------------------------------------
Write-Phase "App -- pharmacenter-quote"

$deploy = Join-Path $quoteRoot "deploy.ps1"
if (-not (Test-Path $deploy)) { Die "deploy.ps1 is missing from $quoteRoot." }

$code = 0
Push-Location $quoteRoot
try {
    if ($Quick) {
        & $deploy $msg
    } else {
        & $deploy -FullBuild $msg
    }
    if ($null -ne $LASTEXITCODE) { $code = $LASTEXITCODE }
} finally {
    Pop-Location
}

if ($code -ne 0) {
    Die "deploy.ps1 exited $code. The database phase already ran -- do not re-run migrations, just fix and deploy again."
}

Write-Phase "Done"
Write-Host "Schema applied and pushed; app deploying on Vercel (~60s)." -ForegroundColor Green
Write-Host "A push is not a deployment -- check the live page before calling it shipped." -ForegroundColor Gray
