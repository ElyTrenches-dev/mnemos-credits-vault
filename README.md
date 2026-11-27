# MnemosCreditsVault (`$ELYT` Compute & Burn Vault)

Non-custodial, non-upgradeable smart contract powering **Mnemos AI** compute credits and permanent **`$ELYT` burn** on **Elysium (Chain `99901`)**.

- **Web:** https://radar.elytrenches.xyz
- **MCP:** https://mcp.elytrenches.xyz
- **License:** MIT

---

## Core On-Chain Invariants

Every invariant below is enforced directly in [`contracts/MnemosCreditsVault.sol`](contracts/MnemosCreditsVault.sol):

1. **Direct `$ELYT` top-ups (`topUpWithELYT`) — Immutable `100%` Permanent Burn**
   - Transfers `$ELYT` from the payer directly to `BURN_ADDRESS` (`0x000000000000000000000000000000000000dEaD`) in the same transaction.
   - Measures actual burn balance delta (`burnAfter - burnBefore`) so fee-on-transfer discrepancies can never over-credit.
   - Zero admin switch, zero treasury `$ELYT` selling, forever.

2. **Native `HYPE` 1-Click top-ups (`topUpWithHYPE`) — Atomic Buy-and-Burn**
   - Single payable transaction (zero ERC-20 approval required — designed for newcomers and x402 autonomous agents).
   - Splits `msg.value` by `hypeBurnBps`, bounded by an **immutable `MIN_HYPE_BURN_BPS = 5000` (`50%`) floor** (configured at `10000` = `100%` at launch).
   - Market-buys `$ELYT` through Elysium's Universal Router (`Montra` v4 pool) and delivers bought `$ELYT` directly to `0x000000000000000000000000000000000000dEaD`, verifying `elytBurned >= minElytOut`.
   - Enforces mandatory `minElytOut > 0` and `deadline >= block.timestamp`.
   - Sweeps any unused `HYPE` refunded by the router back to `msg.sender`, re-verifies the `>= 50%` burn floor on the net settled amount, and emits the exact net payment (`msg.value - hypeRefund`).

3. **Zero Custody & Minimal Bounded Governance**
   - Holds **`0` `$ELYT`** and **`0` `HYPE`** between transactions (`receive()` rejects direct native transfers except inside an active router sweep).
   - Non-upgradeable (no proxy), `ReentrancyGuard`, 2-step ownership transfer (`Ownable2Step`).
   - Owner can adjust `hypeBurnBps` only within `[5000, 10000]`, update `infraTreasury`, pause new top-ups, and bound dust thresholds (`MAX_MIN_HYPE_TOPUP = 5 HYPE`, `MAX_MIN_ELYT_TOPUP = 1,000,000 ELYT`).

---

## Verified Chain 99901 Constants

| Parameter | Value |
|---|---|
| Chain ID | `99901` (Elysium, native `HYPE`) |
| `$ELYT` Token | `0xDf0E34A17cdC564a129edBdf3a272a0492Ef0d4b` |
| Universal Router | `0xA13f7611115752DEB2B13813BDDE16A5073e4b45` |
| Montra v4 Hook | `0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC` |
| `$ELYT` `PoolKey` | `(currency0=0x0, currency1=ELYT, fee=8388608, tickSpacing=200, hooks=0x6b12...8EC)` |
| Verified `elytPoolId` | `0xe49364dcb76efff70a1c08e361eb8b66c5c98e5292ced8244502fd4271af7314` |
| Burn Address | `0x000000000000000000000000000000000000dEaD` |

---

## Verify Locally (Zero External RPC Required)

Requires Node.js `>= 24`.

```bash
npm install
npm test
npm run typecheck
```

The test suite compiles `MnemosCreditsVault.sol` with pinned `solc 0.8.39` (`evmVersion: cancun`), runs it inside a local EVM (`@ethereumjs/evm`), and verifies:
- Exact `keccak256(abi.encode(poolKey)) == elytPoolId`
- Exact Chain 99901 Universal Router 6-field `ExactInputSingleParams` (`minHopPriceX36`) calldata parity against a frozen on-chain capture (`test/radar-native-buy.json`)
- Direct `HYPE` rejection, out-of-flow router refund rejection, odd-wei burn floor rounding, slippage enforcement, and net `HYPE` refund accounting
- `CreditsPurchased` event topic, indexed fields, and canonical ABI decoding
- Reproducible creation bytecode SHA-256 and non-custodial deploy kit

### Deterministic Bytecode & Optional Chain 99901 Gas Estimate

```bash
npm run build
# Optional read-only gas estimate against Chain 99901:
node scripts/build-deploy.ts --rpc https://rpc-live.boxa.club
```

This writes `deploy/MnemosCreditsVault.artifact.json` (ABI, creation bytecode, source & bytecode SHA-256) and `deploy/deployer.html` (self-contained non-custodial browser wallet deployer — never touches private keys).
