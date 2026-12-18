# Correction 2026-12-18 - Tally DayBook Mailer 1.0.1

## Problem
The first scheduled Day Book mail works after Tally is closed and re-opened. The next day, with nobody touching Tally,
the mailer sends **"TallyPrime Disconnected Alert - TallyPrime is unreachable at 127.0.0.1:9000"** (example: 10-Dec-2026 19:45),
although Tally is running normally and only the mailer reports an error.

## Root cause
1. The HTTP client reused one kept-alive connection to Tally (verified: 3 requests -> 1 connection on the old client).
2. Overnight, Tally / Windows silently dropped that idle connection. The next request reused the dead socket and failed with
   `ECONNRESET` / `socket hang up`.
3. The cycle did a **single** 5-second ping and, on that one failure, immediately reported "TallyPrime is unreachable".
   Nothing retried on a new connection. Restarting Tally (or the mailer) created a fresh connection, which is why it worked once.

A TDL event that reloads companies every 24 hours cannot fix this, because the fault is in the mailer's connection, not in Tally.

## Changes
| File | Change |
|---|---|
| `src/tally/client.ts` | No keep-alive: every request uses a brand-new connection (`Connection: close`, `keepAlive: false`). |
| `src/tally/client.ts` | `sendXml` / `exportBinary` repeat once on a new connection after `ECONNRESET`, `EPIPE`, `socket hang up` or `ECONNREFUSED`. |
| `src/tally/client.ts` | New `pingWithRetry()` (4 attempts, 15 s each, waits of 3 s / 10 s / 20 s). Ping timeout raised from 5 s to 15 s (first request after a long idle can be slow). |
| `src/scheduler/orchestrator.ts` | Cycle start uses `pingWithRetry()`. If Tally is still unreachable, it waits 3 minutes and re-runs the whole cycle once **before** sending the alert mail. |
| `src/scheduler/orchestrator.ts` | Per-company retry is now 3 retries (5 s, 15 s, 30 s) instead of 1 (10 s). |
| `test/staleConnection.test.ts` | 7 new tests: new connection per request, recovery from dropped connections, ping retry, real "Tally down" still reported, abort handling. |
| `package.json` | Version 1.0.0 -> 1.0.1. |

Everything else (export logic, Created By / Created Time columns, UI, mail) is unchanged.

## Based on
This correction is built on the code of the `tally-serial-license` branch, i.e. it **includes the latest licence changes**
(two licensed TallyPrime serial numbers `741042099` and `765248040`, more robust serial reading, licence re-check from "Test Tally").
`main` does not contain those last licence commits, so the correction was NOT copied from `main` alone.

Test result: 13 suites, 70 tests passing.

## Getting the installer
**Option A - GitHub builds it (no setup):**
Repo -> **Actions** -> *Build Day Book Mailer installer (2026-12-18 correction)* -> **Run workflow**.
The installer `Tally DayBook Mailer Setup 1.0.1.exe` appears under the run's **Artifacts** and under **Releases** (`correction-2026-12-18`).

**Option B - build on a Windows PC:** install Node.js 22 LTS, then double-click `Build-Installer.bat` in this folder.
The installer is created in `release\`.

## Installing at the client
Run the new installer over the old version (settings in `%APPDATA%\tally-daybook-mailer` are kept), then start the app.

## If an error still appears next morning
Send the last lines of `%APPDATA%\tally-daybook-mailer\logs\` from that time. The log now shows each ping attempt
(`[Tally:ping] Attempt n/4 failed ...`) with the exact error code, which tells us whether Tally itself was blocked
(for example by an open dialog) or the network connection failed.
