import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, before } from "node:test";
import { createEVM, type EVMResult, type Log } from "@ethereumjs/evm";
import { bytesToHex, createAccount, createAddressFromString, hexToBytes, type Address as EvmAddress } from "@ethereumjs/util";
import { compileContracts, vaultSourceName } from "../scripts/vault-compiler.ts";
import {
  concatHex, decodeAbiParameters, decodeEventLog, decodeFunctionData, encodeAbiParameters, encodeEventTopics,
  encodeFunctionData, keccak256, parseAbi, parseAbiParameters, toEventSelector, zeroAddress, type Address, type Hex,
} from "viem";
import radar from "./radar-native-buy.json" with { type: "json" };

const CREDITS_PURCHASED_ABI = parseAbi([
  "event CreditsPurchased(address indexed payer, address indexed beneficiary, uint8 indexed asset, uint256 paymentAmount, uint256 elytBurned, uint256 hypeToBurn, uint256 hypeToInfra, uint64 topUpNonce)",
]);

const HASH = /^0x[0-9a-f]{64}$/i;
const address = (value: string): Address | null =>
  /^0x[0-9a-f]{40}$/i.test(value) ? value.toLowerCase() as Address : null;
const configuredAddress = (value: string | undefined): Address | null => {
  const parsed = address(value?.trim() ?? "");
  return parsed === zeroAddress ? null : parsed;
};
const nonnegativeInt = (value: number) => Number.isSafeInteger(value) && value >= 0;
function logNumber(value: bigint | number | string | null): number {
  if (typeof value === "string" ? !/^0x[0-9a-f]+$/i.test(value)
    : typeof value !== "number" && typeof value !== "bigint") return NaN;
  return Number(value);
}

interface PurchaseLog {
  address: string;
  topics: readonly string[];
  data: string;
  transactionHash: string | null;
  blockNumber: bigint | number | string | null;
  logIndex: number | string | null;
  ts?: number | null;
  removed?: boolean;
}

function decodeCreditsPurchasedLog(log: PurchaseLog, expectedVault: string | null) {
  const vaultAddress = configuredAddress(expectedVault ?? undefined);
  const block = logNumber(log.blockNumber);
  const logIndex = logNumber(log.logIndex);
  const ts = log.ts ?? null;
  if (!vaultAddress || address(log.address) !== vaultAddress || log.removed || !log.transactionHash || !HASH.test(log.transactionHash)
    || !nonnegativeInt(block) || !nonnegativeInt(logIndex) || (ts !== null && !nonnegativeInt(ts))
    || log.topics.length !== 4 || !log.topics.every((topic) => HASH.test(topic)) || !/^0x[0-9a-f]{320}$/i.test(log.data)) return null;
  try {
    const { args } = decodeEventLog({
      abi: CREDITS_PURCHASED_ABI,
      topics: log.topics.map((topic) => topic.toLowerCase()) as [Hex, ...Hex[]],
      data: log.data.toLowerCase() as Hex,
      strict: true,
    });
    if (args.asset !== 0 && args.asset !== 1) return null;
    const topics = encodeEventTopics({ abi: CREDITS_PURCHASED_ABI, eventName: "CreditsPurchased", args });
    const data = encodeAbiParameters(CREDITS_PURCHASED_ABI[0].inputs.slice(3), [
      args.paymentAmount, args.elytBurned, args.hypeToBurn, args.hypeToInfra, args.topUpNonce,
    ]);
    if (data !== log.data.toLowerCase() || topics.some((topic, i) => topic !== log.topics[i]?.toLowerCase())) return null;
    return {
      vaultAddress, txHash: log.transactionHash.toLowerCase(), logIndex, block, ts,
      payer: args.payer.toLowerCase() as Address,
      beneficiary: args.beneficiary.toLowerCase() as Address,
      asset: args.asset === 0 ? "ELYT" : "HYPE",
      paymentAmountRaw: args.paymentAmount,
      elytBurnedRaw: args.elytBurned,
      hypeToBurnRaw: args.hypeToBurn,
      hypeToInfraRaw: args.hypeToInfra,
      topUpNonce: args.topUpNonce,
    };
  } catch {
    return null;
  }
}

const source = readFileSync(new URL("../contracts/MnemosCreditsVault.sol", import.meta.url), "utf8");
const key = radar.key as { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address };
const burn = "0x000000000000000000000000000000000000dead";
const payer = radar.recipient as Address;
const beneficiary = "0x5555555555555555555555555555555555555555";
const treasury = "0x6666666666666666666666666666666666666666";
const poolId = "0xe49364dcb76efff70a1c08e361eb8b66c5c98e5292ced8244502fd4271af7314";
const poolKeyType = parseAbiParameters("(address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)");
const executeAbi = parseAbi(["function execute(bytes commands, bytes[] inputs, uint256 deadline) payable"]);
const captureAbi = parseAbi(["event RouterCalled(bytes data, uint256 value)"]);
const vaultAbi = parseAbi([
  "function elytPoolId() view returns (bytes32)",
  "function topUpWithHYPE(address beneficiary, uint256 minElytOut, uint256 deadline) payable",
  "function topUpWithELYT(address beneficiary, uint256 amount)",
]);
const chargeAbi = parseAbi(["function setRefund(uint256 amount)", "function refundDirectly(address recipient)"]);
const takeOrSweep = parseAbiParameters("address, address, uint256");

const mocks = `
pragma solidity ^0.8.28;
contract MockElyt {
    mapping(address => uint256) public balanceOf;
    function mint(address to, uint256 amount) external { balanceOf[to] += amount; }
    function transferFrom(address, address to, uint256 amount) external returns (bool) {
        balanceOf[to] += amount - 1;
        return true;
    }
}
contract MockRouter {
    event RouterCalled(bytes data, uint256 value);
    uint256 private refund;
    function setRefund(uint256 amount) external { refund = amount; }
    function refundDirectly(address recipient) external {
        (bool ok,) = recipient.call{value: 1}("");
        require(ok);
    }
    function execute(bytes calldata, bytes[] calldata inputs, uint256) external payable {
        emit RouterCalled(msg.data, msg.value);
        (, bytes[] memory actions) = abi.decode(inputs[0], (bytes, bytes[]));
        (address token, address burn, uint256 delta) = abi.decode(actions[2], (address, address, uint256));
        require(delta == 0);
        MockElyt(token).mint(burn, 10);
        (address currency, address recipient, uint256 minimum) = abi.decode(inputs[1], (address, address, uint256));
        require(currency == address(0) && minimum == 0);
        if (refund != 0) {
            (bool ok,) = recipient.call{value: refund}("");
            require(ok);
        }
    }
}`;

type Artifact = ReturnType<typeof compileContracts>[string][string];
let vaultCode: Artifact;
let mockElyt: Artifact;
let mockRouter: Artifact;

before(() => {
  const compiled = compileContracts({ [vaultSourceName]: { content: source }, "Mocks.sol": { content: mocks } });
  vaultCode = compiled[vaultSourceName].MnemosCreditsVault;
  mockElyt = compiled["Mocks.sol"].MockElyt;
  mockRouter = compiled["Mocks.sol"].MockRouter;
});

function succeeded(result: EVMResult) {
  assert.equal(result.execResult.exceptionError, undefined, bytesToHex(result.execResult.returnValue));
  return result.execResult;
}

async function setup(burnBps: number) {
  const evm = await createEVM();
  const caller = createAddressFromString(payer);
  const router = createAddressFromString("0x7777777777777777777777777777777777777777");
  await evm.stateManager.putAccount(caller, createAccount({ balance: 1_000n }));
  await evm.stateManager.putCode(createAddressFromString(key.currency1), hexToBytes(`0x${mockElyt.evm.deployedBytecode.object}`));
  await evm.stateManager.putCode(router, hexToBytes(`0x${mockRouter.evm.deployedBytecode.object}`));

  const args = encodeAbiParameters(
    [parseAbiParameters("address")[0], parseAbiParameters("address")[0], poolKeyType[0], ...parseAbiParameters("address, uint16, uint256, uint256")],
    [key.currency1, router.toString() as Address, key, treasury, burnBps, 0n, 0n],
  );
  const deployment = await evm.runCall({ caller, data: hexToBytes(concatHex([`0x${vaultCode.evm.bytecode.object}`, args])) });
  succeeded(deployment);
  const vault = deployment.createdAddress!;
  const call = (to: EvmAddress, data: Hex, value = 0n) =>
    evm.runCall({ to, caller, data: hexToBytes(data), value });
  const balance = async (a: Address) => (await evm.stateManager.getAccount(createAddressFromString(a)))?.balance ?? 0n;
  return {
    vault, router, call, balance,
    buy: (value: bigint, minElytOut = 5n) => call(vault, encodeFunctionData({
      abi: vaultAbi, functionName: "topUpWithHYPE", args: [beneficiary, minElytOut, 1000n],
    }), value),
    refund: async (amount: bigint) => succeeded(await call(router, encodeFunctionData({
      abi: chargeAbi, functionName: "setRefund", args: [amount],
    }))),
  };
}

function purchaseLog(log: Log): PurchaseLog {
  return {
    address: bytesToHex(log[0]),
    topics: log[1].map(bytesToHex),
    data: bytesToHex(log[2]),
    transactionHash: "0x" + "ab".repeat(32),
    blockNumber: "0x64",
    logIndex: "0x3",
    ts: 700,
  };
}

test("the Solidity PoolKey hashes to the indexed ELYT pool ID", async () => {
  assert.equal(keccak256(encodeAbiParameters(poolKeyType, [key])), poolId);
  const { vault, call } = await setup(10_000);
  const result = succeeded(await call(vault, encodeFunctionData({ abi: vaultAbi, functionName: "elytPoolId" })));
  assert.equal(bytesToHex(result.returnValue), poolId);
});

test("compiled vault router calldata matches the Chain 99901 v4 layout and accounts for swept HYPE", async () => {
  const { vault, buy, refund, balance } = await setup(7_000);
  await refund(2n);
  const [capture, event] = succeeded(await buy(20n)).logs!;
  const captured = decodeEventLog({
    abi: captureAbi, eventName: "RouterCalled", topics: capture![1].map(bytesToHex) as [Hex], data: bytesToHex(capture![2]),
  });
  assert.ok(captured.args);
  assert.equal(captured.args.value, 14n);
  const { args: [commands, [swapInput, sweepInput], deadline] } = decodeFunctionData({ abi: executeAbi, data: captured.args.data });
  assert.equal(commands, radar.commands);
  assert.equal(commands, "0x1004");
  assert.equal(deadline, 1000n);
  const [actions, [swap, settle, take]] = decodeAbiParameters(parseAbiParameters("bytes, bytes[]"), swapInput!);
  assert.equal(actions, radar.actions);
  assert.equal(actions, "0x060b0e");
  assert.equal(swap, radar.swap, "six-field exact-in tuple including minHopPriceX36");
  assert.equal(settle, radar.settle);
  const [token, , openDelta] = decodeAbiParameters(takeOrSweep, radar.take as Hex);
  assert.equal(take, encodeAbiParameters(takeOrSweep, [token, burn, openDelta]), "TAKE uses the three-word layout and pays the burn sink");
  const [currency, , minimum] = decodeAbiParameters(takeOrSweep, radar.sweep as Hex);
  assert.equal(currency, zeroAddress);
  assert.equal(sweepInput, encodeAbiParameters(takeOrSweep, [currency, vault.toString() as Address, minimum]));

  const decoded = decodeCreditsPurchasedLog(purchaseLog(event!), vault.toString());
  assert.ok(decoded);
  assert.equal(decoded.asset, "HYPE");
  assert.equal(decoded.paymentAmountRaw, 18n);
  assert.equal(decoded.hypeToBurnRaw, 12n);
  assert.equal(decoded.hypeToInfraRaw, 6n);
  assert.equal(decoded.elytBurnedRaw, 10n);
  assert.equal(await balance(payer), 982n);
  assert.equal(await balance(treasury), 6n);
  assert.equal(await balance(vault.toString() as Address), 0n);
});

test("vault rejects direct HYPE, out-of-flow router transfers, unsafe refunds and missed slippage", async () => {
  const { vault, router, buy, call, refund, balance } = await setup(5_000);
  assert.ok((await call(vault, "0x", 1n)).execResult.exceptionError);
  assert.ok((await buy(5n, 11n)).execResult.exceptionError);
  await refund(2n);
  assert.ok((await buy(20n)).execResult.exceptionError, "refund pushes settled buyback below the floor");
  await refund(11n);
  assert.ok((await buy(20n)).execResult.exceptionError, "refund exceeds the swap allocation");
  assert.equal(await balance(payer), 1000n);
  assert.equal(await balance(treasury), 0n);
  await refund(0n);
  const [, event] = succeeded(await buy(5n)).logs!;
  assert.equal(decodeCreditsPurchasedLog(purchaseLog(event!), vault.toString())?.hypeToBurnRaw, 3n);
  assert.ok((await call(router, encodeFunctionData({
    abi: chargeAbi, functionName: "refundDirectly", args: [vault.toString() as Address],
  }))).execResult.exceptionError);
  assert.equal(await balance(vault.toString() as Address), 0n);
});

test("Solidity CreditsPurchased topic, indexed fields and net ELYT burn round-trip", async () => {
  const { vault, call } = await setup(10_000);
  const [event] = succeeded(await call(vault, encodeFunctionData({
    abi: vaultAbi, functionName: "topUpWithELYT", args: [beneficiary, 50n],
  }))).logs!;
  const signature = "CreditsPurchased(address,address,uint8,uint256,uint256,uint256,uint256,uint64)";
  const abiEvent = vaultCode.abi.find((item) => item.type === "event" && item.name === "CreditsPurchased");
  assert.ok(abiEvent);
  assert.equal(toEventSelector(CREDITS_PURCHASED_ABI[0]), toEventSelector(signature));
  const log = purchaseLog(event!);
  assert.equal(log.topics[0], toEventSelector(signature));
  assert.deepEqual(decodeCreditsPurchasedLog(log, vault.toString()), {
    vaultAddress: vault.toString(), txHash: log.transactionHash, logIndex: 3, block: 100, ts: 700,
    payer, beneficiary, asset: "ELYT", paymentAmountRaw: 49n, elytBurnedRaw: 49n,
    hypeToBurnRaw: 0n, hypeToInfraRaw: 0n, topUpNonce: 1n,
  });
  assert.equal(decodeCreditsPurchasedLog(log, null), null);
  assert.equal(decodeCreditsPurchasedLog(log, treasury), null);
  assert.equal(decodeCreditsPurchasedLog({ ...log, removed: true }, vault.toString()), null);
  assert.equal(decodeCreditsPurchasedLog({ ...log, blockNumber: null }, vault.toString()), null);
  assert.equal(decodeCreditsPurchasedLog({ ...log, data: log.data + "00" }, vault.toString()), null);
  const [topic, p, b] = log.topics;
  assert.equal(decodeCreditsPurchasedLog({ ...log, topics: [topic!, p!, b!, "0x" + "0".repeat(63) + "2"] }, vault.toString()), null);
});
