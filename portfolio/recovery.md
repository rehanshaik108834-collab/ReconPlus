# Verify, run and recover

Download the named ZIP and checksum from the [v1.1.0 release](https://github.com/rehanshaik108834-collab/ReconPlus/releases/tag/v1.1.0). Keep the ZIP and its adjacent SHA-256 file together. From PowerShell in the download directory, compare the checksum before extracting. Use a fresh directory outside a synced folder. A matching checksum detects corruption when the checksum comes from a trusted copy.

```powershell
$zip = 'ReconPlus-v1.1.0.zip'
$expected = ((Get-Content "$zip.sha256" -Raw).Trim() -split '\s+')[0]
if ((Get-FileHash $zip -Algorithm SHA256).Hash -ne $expected) { throw 'Checksum mismatch' }
$target = Join-Path $env:LOCALAPPDATA ("rp-" + [guid]::NewGuid())
Expand-Archive -LiteralPath $zip -DestinationPath $target
Set-Location "$target/ReconPlus"
```

Use Node 22.13+ on the 22 line, Node 24 or Node 26 with npm. Start Docker Desktop with Linux containers on x86-64, Compose v2 and BuildKit. Use a trusted private machine with internet access for the initial dependencies. Keep the demo bound to loopback. Never supply real gateway keys.

```powershell
npm ci --ignore-scripts
npm run check
$env:RECONPLUS_IMAGE_TAG = 'rp22local'
docker compose --profile demo build migrate
docker compose --profile demo build webhook-intake payments chaos-gateway
docker compose --profile demo pull postgres redpanda
npm run sandbox:up
```

Stop on a failed command. After the guest sandbox ready message, open `http://127.0.0.1:41804/` in Chrome. Enter the sandbox and look for ₹15,223.70. Follow the [case](../README.md). The operator console on port 4000 is a different workflow.

## If something fails

- **No Docker connection.** Check `docker info` and `docker compose version`. Confirm the same Docker engine and shell image tag are in use before rebuilding.
- **Interrupted reset or shutdown.** Press Ctrl+C once. Wait for cleanup. If a process was killed, wait for Compose to finish, then run `npm run sandbox:cleanup` in this directory with the same tag and Docker engine. Keep admission closed if cleanup fails. Do not prune unrelated volumes.
- **Damaged files.** Extract another verified copy. Repeat the install and builds. Credentials and visitor volumes are intentionally absent. Recovery creates fresh samples. A previous visitor's data should never be restored.
- **Expired trial link.** Use the bundled recording and local sandbox. This archive cannot restart a cloud VM. A future deployment needs a new approved budget, domain, HTTPS certificate and fresh isolation checks.

The archive version identifies this handoff. Individual workspace package versions are unchanged.
