import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import {
  encodeDeployData, encodeAbiParameters, formatEther, isAddress, keccak256, parseAbiParameters,
  parseEther, toFunctionSelector, zeroAddress, type Address, type Hex,
} from "viem";
import { compileContracts, compilerSettings, compilerVersion, vaultSourceName } from "./vault-compiler.ts";
import { dryRun, dryRunTreasury } from "./vault-dry-run.ts";

const chainId = 99901;
const defaultRpc = "https://rpc-live.boxa.club";
const explorer = "https://elysium.kinetiq.xyz/explorer";
const elyt = "0xDf0E34A17cdC564a129edBdf3a272a0492Ef0d4b";
const router = "0xA13f7611115752DEB2B13813BDDE16A5073e4b45";
const burn = "0x000000000000000000000000000000000000dEaD";
const poolKey = {
  currency0: zeroAddress, currency1: elyt, fee: 8388608, tickSpacing: 200,
  hooks: "0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC",
} as const;
const poolId = "0xe49364dcb76efff70a1c08e361eb8b66c5c98e5292ced8244502fd4271af7314";
const minElyt = parseEther("1000");
const minHype = parseEther("0.01");
const launchBps = 10000;
const floorBps = 5000;
const poolKeyType = parseAbiParameters("(address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)");
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function build(treasury: Address | null) {
  const source = readFileSync(new URL("../contracts/MnemosCreditsVault.sol", import.meta.url));
  const { abi, evm } = compileContracts({ [vaultSourceName]: { content: source.toString("utf8") } })[vaultSourceName].MnemosCreditsVault;
  const bytecode: Hex = `0x${evm.bytecode.object}`;
  if (keccak256(encodeAbiParameters(poolKeyType, [poolKey])) !== poolId) throw new Error("Pool key mismatch");
  const deployData = (address: Address) => encodeDeployData({
    abi, bytecode, args: [elyt, router, poolKey, address, launchBps, minElyt, minHype],
  });
  const artifact = {
    contract: "MnemosCreditsVault", chainId, compilerVersion, compilerSettings, abi, bytecode,
    sourceSha256: sha256(source),
    bytecodeSha256: sha256(Buffer.from(evm.bytecode.object, "hex")),
    expectedElytPoolId: poolId, burnAddress: burn, minHypeBurnBps: floorBps,
    constructorArgs: {
      _elyt: elyt, _universalRouter: router, _poolKey: poolKey,
      _infraTreasury: treasury ?? "REPLACE_WITH_TREASURY_ADDRESS", _initialHypeBurnBps: launchBps,
      _minElytTopUp: minElyt.toString(), _minHypeTopUp: minHype.toString(),
    },
    deployData: treasury ? deployData(treasury) : null,
  };
  return { artifact, deployData };
}

async function estimate(rpc: string, data: Hex) {
  const call = async (method: string, params: unknown[] = []) => {
    const response = await fetch(rpc, {
      method: "POST", headers: { "content-type": "application/json", "user-agent": "mnemos-deploy-kit/1" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`RPC HTTP ${response.status}`);
    const body = await response.json();
    if (!/^0x[0-9a-f]+$/i.test(body.result ?? "")) throw new Error(`${method}: ${body.error?.message ?? "no result"}`);
    return BigInt(body.result);
  };
  try {
    if (await call("eth_chainId") !== BigInt(chainId)) throw new Error("RPC is not Chain 99901");
    const [gas, gasPrice] = await Promise.all([call("eth_estimateGas", [{ data }]), call("eth_gasPrice")]);
    console.log(`Chain 99901: ${gas} gas at ${gasPrice} wei/gas = ${formatEther(gas * gasPrice)} HYPE (estimate)`);
  } catch (error) {
    console.log(`Chain 99901 estimate skipped: ${(error as Error).message}`);
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    treasury: { type: "string" }, rpc: { type: "string" }, "out-dir": { type: "string" },
  } });
  const treasury = values.treasury as Address | undefined;
  if (treasury !== undefined && (!isAddress(treasury) || treasury === zeroAddress)) {
    throw new Error("--treasury must be a nonzero EVM address");
  }
  const out = values["out-dir"] ?? new URL("../deploy/", import.meta.url);
  const output = (file: string) => typeof out === "string" ? `${out}/${file}` : new URL(file, out);
  const { artifact, deployData } = build(treasury ?? null);
  const testTreasury = treasury ?? dryRunTreasury;
  const testData = deployData(testTreasury);
  const gas = await dryRun(testData, { elyt, router, treasury: testTreasury, burn, poolId, minElyt, minHype });
  console.log(`Local EVM passed: constructor, direct ELYT burn, HYPE net payment and zero vault balances (${gas} creation execution gas)`);

  // Why: replace only the static ABI word for the treasury. viem builds all other words from the compiled ABI.
  // Change when: the constructor layout changes.
  const treasuryWordIndex = 7;
  const treasuryWordOffset = artifact.bytecode.length + treasuryWordIndex * 64;
  if (testData.slice(treasuryWordOffset, treasuryWordOffset + 64) !== testTreasury.slice(2).toLowerCase().padStart(64, "0")) {
    throw new Error("Unexpected constructor treasury position");
  }
  const template = readFileSync(new URL("./deployer.template.html", import.meta.url), "utf8");
  const browserConfig = {
    chainId: `0x${chainId.toString(16)}`, rpc: defaultRpc, explorer,
    args: artifact.constructorArgs, poolId, burn, floorBps,
    bytecodeLength: artifact.bytecode.length, treasuryWordOffset,
    dataStart: testData.slice(0, treasuryWordOffset), dataEnd: testData.slice(treasuryWordOffset + 64),
    poolIdSelector: toFunctionSelector("elytPoolId()"),
  };
  mkdirSync(out, { recursive: true });
  writeFileSync(output("MnemosCreditsVault.artifact.json"), JSON.stringify(artifact, null, 2) + "\n");
  writeFileSync(output("deployer.html"), template.replace("__MNEMOS_DEPLOY_CONFIG__", JSON.stringify(browserConfig)));

  if (values.rpc) {
    if (!treasury) console.log("RPC estimate uses a dry-run treasury address.");
    await estimate(values.rpc, testData);
  }
  console.log("Hardware wallet: from the repo root, set TREASURY to your address and use one command below.");
  const ctor = "constructor(address,address,(address,address,uint24,int24,address),address,uint16,uint256,uint256)";
  const key = `(${poolKey.currency0},${poolKey.currency1},${poolKey.fee},${poolKey.tickSpacing},${poolKey.hooks})`;
  console.log(`ARGS=$(cast abi-encode '${ctor}' ${elyt} ${router} '${key}' "${'$'}{TREASURY:?set TREASURY}" ${launchBps} ${minElyt} ${minHype})`);
  console.log(`BYTECODE=$(jq -r .bytecode deploy/MnemosCreditsVault.artifact.json)`);
  for (const signer of ["ledger", "trezor"]) {
    console.log(`cast send --chain 99901 --rpc-url ${defaultRpc} --${signer} --create "${'$'}{BYTECODE}${'$'}{ARGS#0x}"`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
