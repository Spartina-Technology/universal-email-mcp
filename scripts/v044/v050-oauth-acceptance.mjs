// V0.5 P5 shim — email-mcp-ops.yml executes scripts/v044/<script>; this file
// delegates to the real OAuth protocol acceptance harness in scripts/v050/.
import { runAcceptance } from '../v050/oauth-acceptance.mjs';

await runAcceptance();
