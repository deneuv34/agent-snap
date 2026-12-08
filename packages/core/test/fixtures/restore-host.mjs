import { SnapClient } from "../../dist/client.js"
import { mintRestoreConfirmation } from "../../dist/confirmation.js"

const { bin, confirmation } = JSON.parse(process.argv[2])
const client = new SnapClient({ bin })
client.restore(mintRestoreConfirmation(confirmation), { timeoutMs: 600_000 }).then(
  (result) => console.log(JSON.stringify({ outcome: result.outcome })),
  (error) => console.log(JSON.stringify({ error: error.name })),
)
