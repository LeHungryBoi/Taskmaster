// Print a phone-pairing QR code (and optionally save it as SVG) for Taskmaster.
//
// The QR encodes `<baseUrl>/#token=<token>`: the token lives in the URL fragment, which
// browsers never send to the server or write to Caddy/CrowdSec logs.
//
// Usage:
//   node scripts/pair.mjs --token-file ~/data/taskmaster/token
//   node scripts/pair.mjs --token-file ~/data/taskmaster/token --svg ~/data/taskmaster/pairing.svg
//   node scripts/pair.mjs --base-url https://example.net/taskmaster/ --token-file token.txt

import fs from "node:fs";
import path from "node:path";
import { encodeQr, renderTerminalQr, renderSvgQr } from "./qr.mjs";

const DEFAULT_BASE_URL = "https://eating-shits.dynv6.net/taskmaster/";

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) throw new Error(`Unexpected argument: ${arg}`);
    const key = arg.slice(2);
    const val = argv[i + 1];
    if (val === undefined || val.startsWith("--")) throw new Error(`Missing value for --${key}`);
    out[key] = val;
    i++;
  }
  return out;
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }

  const baseUrl = (args["base-url"] || process.env.TASKMASTER_PUBLIC_URL || DEFAULT_BASE_URL).replace(/\/+$/, "");
  const tokenFile = args["token-file"] || process.env.TASKMASTER_TOKEN_FILE;
  let token = args.token || process.env.TASKMASTER_TOKEN || "";
  if (!token && tokenFile) {
    const resolved = tokenFile.startsWith("~/")
      ? path.join(process.env.HOME || process.env.USERPROFILE || "", tokenFile.slice(2))
      : tokenFile;
    token = fs.readFileSync(resolved, "utf8").trim();
  }
  if (!token) {
    console.error("Usage: node scripts/pair.mjs --token-file <path> [--base-url <url>] [--svg <path>]");
    process.exit(2);
  }

  const pairUrl = `${baseUrl}/#token=${encodeURIComponent(token)}`;
  const { modules } = encodeQr(pairUrl);

  console.log(`Pairing base URL: ${baseUrl}/  (token from ${tokenFile || "argument"}, fragment #token=...)`);
  console.log(renderTerminalQr(modules));

  if (args.svg) {
    const outPath = path.resolve(args.svg);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, renderSvgQr(modules), { mode: 0o600 });
    fs.chmodSync(outPath, 0o600);
    console.log(`Pairing QR saved: ${outPath} (mode 600, contains the token)`);
  }
}

main();
