import assert from "node:assert/strict";
import { createEVM, type EVMResult } from "@ethereumjs/evm";
import { bytesToHex, createAccount, createAddressFromString, hexToBytes } from "@ethereumjs/util";
import { decodeEventLog, encodeFunctionData, parseAbi, parseEther, type Address, type Hex } from "viem";
import { compileContracts } from "./vault-compiler.ts";

export const dryRunTreasury: Address = "0x6666666666666666666666666666666666666666";
const payer = "0x5555555555555555555555555555555555555555";
const beneficiary = "0x7777777777777777777777777777777777777777";
const mockSource = `
pragma solidity ^0.8.28;
contract MockToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) private allowance;
    function mint(address to, uint256 value) external { balanceOf[to] += value; }
    function approve(address spender, uint256 value) external {
        allowance[msg.sender][spender] = value;
    }
    function transferFrom(address from, address to, uint256 value) external returns (bool) {
        allowance[from][msg.sender] -= value;
        balanceOf[from] -= value;
        balanceOf[to] += value;
        return true;
    }
}
contract MockRouter {
    function execute(bytes calldata, bytes[] calldata inputs, uint256) external payable {
        (, bytes[] memory actions) = abi.decode(inputs[0], (bytes, bytes[]));
        (address token, address sink,) = abi.decode(actions[2], (address, address, uint256));
        MockToken(token).mint(sink, 100 ether);
        (, address refundTo,) = abi.decode(inputs[1], (address, address, uint256));
        (bool ok,) = refundTo.call{value: 0.001 ether}("");
        require(ok);
    }
}
`;
const checks = parseAbi([
  "function elytPoolId() view returns (bytes32)",
  "function MIN_HYPE_BURN_BPS() view returns (uint16)",
  "function hypeBurnBps() view returns (uint16)",
  "function BURN_ADDRESS() view returns (address)",
  "function owner() view returns (address)",
  "function infraTreasury() view returns (address)",
  "function mint(address to, uint256 value)",
  "function balanceOf(address) view returns (uint256)",
  "function approve(address spender, uint256 value)",
  "function topUpWithELYT(address beneficiary, uint256 amount)",
  "function topUpWithHYPE(address beneficiary, uint256 minElytOut, uint256 deadline) payable",
  "event CreditsPurchased(address indexed payer, address indexed beneficiary, uint8 indexed asset, uint256 paymentAmount, uint256 elytBurned, uint256 hypeToBurn, uint256 hypeToInfra, uint64 topUpNonce)",
]);

function success(result: EVMResult) {
  assert.equal(result.execResult.exceptionError, undefined, bytesToHex(result.execResult.returnValue));
  return result.execResult;
}

export async function dryRun(deployData: Hex, constants: {
  elyt: Address; router: Address; treasury: Address; burn: Address; poolId: Hex;
  minElyt: bigint; minHype: bigint;
}) {
  const evm = await createEVM();
  const caller = createAddressFromString(payer);
  const mocks = compileContracts({ "DryRun.sol": { content: mockSource } })["DryRun.sol"];
  await evm.stateManager.putAccount(caller, createAccount({ balance: parseEther("10") }));
  for (const [address, name] of [[constants.elyt, "MockToken"], [constants.router, "MockRouter"]]) {
    await evm.stateManager.putCode(createAddressFromString(address), hexToBytes(`0x${mocks[name].evm.deployedBytecode.object}`));
  }

  const deployment = await evm.runCall({ caller, data: hexToBytes(deployData) });
  const deployGas = success(deployment).executionGasUsed;
  assert.ok(deployment.createdAddress);
  const vault = deployment.createdAddress.toString() as Address;
  const call = async (to: Address, data: Hex, value = 0n) => success(await evm.runCall({
    caller, to: createAddressFromString(to), data: hexToBytes(data), value,
  }));
  const read = async (name: "elytPoolId" | "MIN_HYPE_BURN_BPS" | "hypeBurnBps" | "BURN_ADDRESS" | "owner" | "infraTreasury") =>
    bytesToHex((await call(vault, encodeFunctionData({ abi: checks, functionName: name }))).returnValue);
  const tokenBalance = async (address: Address) => BigInt(bytesToHex((await call(constants.elyt,
    encodeFunctionData({ abi: checks, functionName: "balanceOf", args: [address] }))).returnValue));
  const event = (result: ReturnType<typeof success>) => {
    const log = result.logs?.find(([address]) => bytesToHex(address) === vault);
    assert.ok(log);
    return decodeEventLog({
      abi: checks, eventName: "CreditsPurchased", topics: log[1].map(bytesToHex) as [Hex, ...Hex[]], data: bytesToHex(log[2]),
    }).args;
  };

  assert.equal(await read("elytPoolId"), constants.poolId);
  assert.equal(BigInt(await read("MIN_HYPE_BURN_BPS")), 5000n);
  assert.equal(BigInt(await read("hypeBurnBps")), 10000n);
  assert.equal(BigInt(await read("BURN_ADDRESS")), BigInt(constants.burn));
  assert.equal(BigInt(await read("owner")), BigInt(payer));
  assert.equal(BigInt(await read("infraTreasury")), BigInt(constants.treasury));
  await call(constants.elyt, encodeFunctionData({ abi: checks, functionName: "mint", args: [payer, constants.minElyt] }));
  await call(constants.elyt, encodeFunctionData({ abi: checks, functionName: "approve", args: [vault, constants.minElyt] }));
  const direct = await call(vault, encodeFunctionData({ abi: checks, functionName: "topUpWithELYT", args: [beneficiary, constants.minElyt] }));
  assert.deepEqual(event(direct), {
    payer, beneficiary, asset: 0, paymentAmount: constants.minElyt, elytBurned: constants.minElyt,
    hypeToBurn: 0n, hypeToInfra: 0n, topUpNonce: 1n,
  });
  assert.equal(await tokenBalance(constants.burn), constants.minElyt);
  assert.equal(await tokenBalance(payer), 0n);
  const expectedBurn = parseEther("100");
  const native = await call(vault, encodeFunctionData({
    abi: checks, functionName: "topUpWithHYPE", args: [beneficiary, expectedBurn, (1n << 64n) - 1n],
  }), constants.minHype);
  const net = constants.minHype - parseEther("0.001");
  assert.deepEqual(event(native), {
    payer, beneficiary, asset: 1, paymentAmount: net, elytBurned: expectedBurn,
    hypeToBurn: net, hypeToInfra: 0n, topUpNonce: 2n,
  });
  assert.equal((await evm.stateManager.getAccount(caller))?.balance, parseEther("10") - net);
  assert.equal(await tokenBalance(constants.burn), constants.minElyt + expectedBurn);
  assert.equal(await tokenBalance(vault), 0n);
  assert.equal((await evm.stateManager.getAccount(deployment.createdAddress))?.balance, 0n);
  return deployGas;
}
