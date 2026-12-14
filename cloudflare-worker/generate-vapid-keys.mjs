#!/usr/bin/env node
// ── VAPID Key Generator for Web Push Notifications ────────────────────────
// Run once: node generate-vapid-keys.mjs
// Outputs the keys you need for the app (.env) and Cloudflare Worker (secrets).
//
// Uses Node.js built-in crypto — no dependencies needed.

import { webcrypto } from "node:crypto";

const subtle = webcrypto.subtle;

/** Convert ArrayBuffer to base64url string */
function bufToBase64url(buf) {
  return Buffer.from(buf)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function main() {
  // Generate ECDSA P-256 key pair (the standard for VAPID / Web Push)
  const keyPair = await subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true, // extractable
    ["sign", "verify"]
  );

  // Export public key as raw (65 bytes: 0x04 + x(32) + y(32))
  const publicKeyRaw = await subtle.exportKey("raw", keyPair.publicKey);
  const publicKeyBase64url = bufToBase64url(publicKeyRaw);

  // Export private key as JWK (needed by Cloudflare Worker for signing)
  const privateKeyJWK = await subtle.exportKey("jwk", keyPair.privateKey);

  // Also export public key as JWK for completeness
  const publicKeyJWK = await subtle.exportKey("jwk", keyPair.publicKey);

  console.log("\n" + "═".repeat(70));
  console.log("  🔑  VAPID Keys Generated Successfully!");
  console.log("═".repeat(70));

  console.log("\n┌─────────────────────────────────────────────────────────┐");
  console.log("│  1. ADD TO YOUR APP's .env FILE                        │");
  console.log("└─────────────────────────────────────────────────────────┘\n");
  console.log(`VITE_VAPID_PUBLIC_KEY=${publicKeyBase64url}`);

  console.log("\n┌─────────────────────────────────────────────────────────┐");
  console.log("│  2. ADD AS CLOUDFLARE WORKER SECRET                    │");
  console.log("│     wrangler secret put VAPID_PRIVATE_JWK              │");
  console.log("└─────────────────────────────────────────────────────────┘\n");
  console.log("Paste this JSON when prompted:\n");
  console.log(JSON.stringify(privateKeyJWK));

  console.log("\n┌─────────────────────────────────────────────────────────┐");
  console.log("│  3. ALSO ADD PUBLIC KEY TO WORKER SECRET               │");
  console.log("│     wrangler secret put VAPID_PUBLIC_KEY               │");
  console.log("└─────────────────────────────────────────────────────────┘\n");
  console.log(`Paste: ${publicKeyBase64url}`);

  console.log("\n┌─────────────────────────────────────────────────────────┐");
  console.log("│  4. GENERATE AN API KEY FOR THE APP ↔ WORKER AUTH      │");
  console.log("│     wrangler secret put API_KEY                        │");
  console.log("└─────────────────────────────────────────────────────────┘\n");
  const apiKey = bufToBase64url(webcrypto.getRandomValues(new Uint8Array(32)));
  console.log(`Paste: ${apiKey}`);
  console.log(`Also add to .env: VITE_PUSH_API_KEY=${apiKey}`);

  console.log("\n┌─────────────────────────────────────────────────────────┐");
  console.log("│  5. GENERATE A CRON SECRET (for cron-job.org)          │");
  console.log("│     wrangler secret put CRON_SECRET                    │");
  console.log("└─────────────────────────────────────────────────────────┘\n");
  const cronSecret = bufToBase64url(webcrypto.getRandomValues(new Uint8Array(32)));
  console.log(`Paste: ${cronSecret}`);
  console.log(`Also save this — you'll put it in cron-job.org headers.`);

  console.log("\n" + "═".repeat(70));
  console.log("  ⚠️  SAVE THESE VALUES NOW — they won't be shown again!");
  console.log("═".repeat(70));

  // Also write a summary file for reference
  console.log("\n📄 Writing keys to vapid-keys.json (DO NOT commit this file!)\n");

  const keysJson = {
    _warning: "DO NOT commit this file to git! Add it to .gitignore.",
    publicKey: publicKeyBase64url,
    privateKeyJWK,
    publicKeyJWK,
    apiKey,
    cronSecret,
    generatedAt: new Date().toISOString(),
  };

  // Write to stdout-friendly format
  const fs = await import("node:fs");
  fs.writeFileSync(
    new URL("./vapid-keys.json", import.meta.url),
    JSON.stringify(keysJson, null, 2) + "\n"
  );

  console.log("✅ Done! Follow the steps above to configure your app and worker.\n");
}

main().catch((err) => {
  console.error("Failed to generate keys:", err);
  process.exit(1);
});
