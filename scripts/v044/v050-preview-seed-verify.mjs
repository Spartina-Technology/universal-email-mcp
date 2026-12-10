// V0.5 shim — email-mcp-ops.yml executes scripts/v044/<script>; this file
// delegates to the preview seed + ChatGPT-style chain verifier in scripts/v050/.
import { runSeedVerify } from '../v050/preview-seed-verify.mjs';

await runSeedVerify();
