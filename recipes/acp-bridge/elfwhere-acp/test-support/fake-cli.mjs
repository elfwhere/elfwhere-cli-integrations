#!/usr/bin/env node
// A stand-in for elfwhere-cli: records each call, plays listen messages.
import fs from "node:fs";
const args = process.argv.slice(2); // --as NAME cmd ...
const cmd = args[2];
let input = "";
if (cmd === "send") input = fs.readFileSync(0, "utf8");
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args, input }) + "\n");
if (cmd === "--version") console.log("elfwhere-cli 1.40.0");
else if (cmd === "listen") {
  for (const l of fs.readFileSync(process.env.FAKE_MESSAGES, "utf8").split("\n").filter(Boolean)) console.log(l);
  setInterval(() => {}, 1000);
} else if (cmd === "ask") {
  process.exit(Number(process.env.FAKE_ASK_CODE ?? 0));
}
