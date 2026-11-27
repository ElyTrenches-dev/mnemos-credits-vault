import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";
import { createEVM } from "@ethereumjs/evm";
import { bytesToHex, createAddressFromString, hexToBytes } from "@ethereumjs/util";
import { decodeFunctionResult, encodeDeployData, encodeFunctionData, type Address } from "viem";
import { test } from "node:test";

const expectedPool = "0xe49364dcb76efff70a1c08e361eb8b66c5c98e5292ced8244502fd4271af7314";
const treasury = "0x1234567890123456789012345678901234567890";
const script = fileURLToPath(new URL("../scripts/build-deploy.ts", import.meta.url));
const hash = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

test("CLI produces reproducible creation code, deployable calldata and a self-contained wallet page", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mnemos-deploy-kit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (...flags: string[]) => execFileSync(process.execPath, [script, "--out-dir", dir, ...flags], { encoding: "utf8" });
  const read = (name: string) => readFileSync(join(dir, name), "utf8");
  assert.match(run(), /Local EVM passed/);
  const unsigned = JSON.parse(read("MnemosCreditsVault.artifact.json"));
  assert.equal(unsigned.constructorArgs._infraTreasury, "REPLACE_WITH_TREASURY_ADDRESS");
  assert.equal(unsigned.deployData, null);
  const html = read("deployer.html");
  assert.match(html, /<!doctype html>/);
  assert.match(html, /window\.ethereum/);
  assert.match(html, /eth_sendTransaction/);
  assert.match(html, /CREDITS_VAULT_ADDRESS=/);
  assert.doesNotMatch(html, /private[_ -]?key|<script[^>]+src=|eth_sendRawTransaction/i);
  for (const value of [
    "0x1863d", "0xDf0E34A17cdC564a129edBdf3a272a0492Ef0d4b", "0xA13f7611115752DEB2B13813BDDE16A5073e4b45",
    "0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC", "0x000000000000000000000000000000000000dEaD", expectedPool,
  ]) assert.ok(html.includes(value), value);
  const js = html.match(/<script>([\s\S]+)<\/script>/)?.[1];
  assert.ok(js);
  new Script(js);
  const config = JSON.parse(js.match(/const config = (.+);/)![1]);
  const browserData = config.dataStart + treasury.slice(2).padStart(64, "0") + config.dataEnd;

  assert.match(run("--treasury", treasury), /--ledger --create/);
  const artifact = JSON.parse(read("MnemosCreditsVault.artifact.json"));
  assert.equal(artifact.chainId, 99901);
  assert.equal(artifact.expectedElytPoolId, expectedPool);
  assert.equal(artifact.bytecode, unsigned.bytecode);
  assert.equal(artifact.sourceSha256, hash(readFileSync(new URL("../contracts/MnemosCreditsVault.sol", import.meta.url))));
  assert.equal(artifact.bytecodeSha256, hash(hexToBytes(artifact.bytecode)));
  const args = artifact.constructorArgs;
  const data = encodeDeployData({
    abi: artifact.abi, bytecode: artifact.bytecode,
    args: [args._elyt, args._universalRouter, args._poolKey, treasury, 10000, 1000n * 10n ** 18n, 10n ** 16n],
  });
  assert.equal(artifact.deployData, data);
  assert.equal(browserData, data);
  const evm = await createEVM();
  const caller = createAddressFromString("0x8888888888888888888888888888888888888888");
  const deployed = await evm.runCall({ caller, data: hexToBytes(data) });
  assert.equal(deployed.execResult.exceptionError, undefined);
  assert.ok(deployed.createdAddress);
  for (const [functionName, expected] of [["elytPoolId", expectedPool], ["infraTreasury", treasury as Address]]) {
    const checked = await evm.runCall({
      caller, to: deployed.createdAddress,
      data: hexToBytes(encodeFunctionData({ abi: artifact.abi, functionName })),
    });
    assert.equal(checked.execResult.exceptionError, undefined);
    assert.equal(decodeFunctionResult({ abi: artifact.abi, functionName, data: bytesToHex(checked.execResult.returnValue) }), expected);
  }
});
