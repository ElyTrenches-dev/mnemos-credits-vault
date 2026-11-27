import solc from "solc";
import type { Abi } from "viem";

type Contract = {
  abi: Abi;
  evm: { bytecode: { object: string }; deployedBytecode: { object: string } };
};

export const compilerVersion = solc.version();
// Why: deploy and parity must test the same virtual source name and compiler settings.
// Change when: the vault's target EVM or release compiler settings change.
export const vaultSourceName = "Vault.sol";
export const compilerSettings = {
  evmVersion: "cancun",
  outputSelection: { "*": { "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object"] } },
};

export function compileContracts(sources: Record<string, { content: string }>) {
  const result = JSON.parse(solc.compile(JSON.stringify({ language: "Solidity", sources, settings: compilerSettings })));
  const errors = result.errors?.filter((entry: { severity: string }) => entry.severity === "error") ?? [];
  if (errors.length) throw new Error(errors.map((entry: { formattedMessage: string }) => entry.formattedMessage).join("\n"));
  return result.contracts as Record<string, Record<string, Contract>>;
}
