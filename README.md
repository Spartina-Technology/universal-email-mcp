# universal-email-mcp

An open-source, provider-agnostic Email MCP server & operational control plane for AI agents to read, search, thread, draft, and safely send mail through policy-bounded Vercel deployments and GitHub Actions automation.

![Universal Email MCP Architecture](docs/figures/universal-email-mcp-architecture.svg)

> Editable architecture diagram: [`docs/figures/universal-email-mcp-architecture.drawio`](docs/figures/universal-email-mcp-architecture.drawio) · Full deep-dive: [`docs/ARCHITECTURE-BLOG.md`](docs/ARCHITECTURE-BLOG.md)

---

## Repository Scope on `main`

The `main` branch currently holds the **GitHub Actions CI/Deployment/Scheduler/Ops control workflows** and the **zero-dependency public-internet MCP acceptance harness** (`scripts/live-acceptance.mjs`), while application TypeScript sources land separately (`.github/workflows/ci.yml` conditionally activates `npm ci` / `typecheck` / `lint` / `test` / `build` once `package.json` is present on `main`).

| File | Role | Trigger / Execution Model |
| :--- | :--- | :--- |
| `.github/workflows/ci.yml` | Conditional Node 22 verify (`node:sqlite` + Vitest 5) | `push` / `pull_request` / `workflow_dispatch` |
| `.github/workflows/vercel-deploy-email-engine.yml` | REST API deployment (`POST /v13/deployments`, esbuild `api/serverless.cjs`, deep smoke `tools/list == 27`) | `pull_request` (Preview isolated DB `email_engine_preview`) & `workflow_dispatch` (Production) |
| `.github/workflows/email-engine-scheduler.yml` | High-frequency 5-min batch cron (`dispatch`, `sync`, `classify`, `reconcile`, `health`, `report`) | `schedule: */5 * * * *` & `workflow_dispatch` |
| `.github/workflows/email-engine-daily-report.yml` | Daily summary generation (`POST /api/v1/cron/report`) | `schedule: 0 12 * * *` & `workflow_dispatch` |
| `.github/workflows/email-live-acceptance.yml` | Read-only live IMAP & 27-tool MCP acceptance over `POST /mcp` | `workflow_dispatch` |
| `.github/workflows/email-mcp-ops.yml` | Controlled closed-loop ops runner (`scripts/v044/<script>`) with HMAC token minting | `workflow_dispatch` |
| `scripts/live-acceptance.mjs` | Zero-dependency Node acceptance probe (`maskAddress`, SHA-256 `bodyFingerprint`) | Runner or `BASE_URL=... API_TOKEN=... node scripts/live-acceptance.mjs` |
| `scripts/render_drawio_svg.py` | Deterministic stdlib Kunling v2 Draw.io XML -> SVG compiler | `python scripts/render_drawio_svg.py --check` |

## Recompiling the Architecture Diagram

```bash
python scripts/render_drawio_svg.py --check
```

## License

See [`LICENSE`](LICENSE).
