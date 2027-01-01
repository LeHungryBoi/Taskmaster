// Entry point for the Taskmaster Pocket ID gateway.
// Runs as an unprivileged user (e.g. fatty on cuteboi) with .env in the project directory.

import { readConfig } from "./config.js";
import { createGatewayServer } from "./app.js";

const config = readConfig();
const server = createGatewayServer({ config });

server.listen(config.port, config.host, () => {
  const base = config.basePath || "";
  console.log(`[taskmaster-gateway] listening on http://${config.host}:${config.port}${base || ""}`);
  console.log(`[taskmaster-gateway] Pocket ID issuer=${config.issuer} clientId=${config.clientId}`);
  console.log(`[taskmaster-gateway] LM Studio upstream=${config.lmStudioBaseUrl} (API key loaded from environment/.env)`);
});

server.on("error", (err) => {
  console.error(`[taskmaster-gateway] server error: ${err.message}`);
  process.exit(1);
});
