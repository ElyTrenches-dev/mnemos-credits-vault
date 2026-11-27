// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/**
 * @title MnemosCreditsVault
 * @notice Non-custodial, immutable compute-credit top-up and $ELYT burn vault for Elysium Chain 99901.
 *
 * Economic invariants (enforced on-chain):
 *   1. Direct $ELYT top-ups (topUpWithELYT):
 *      - 100% of $ELYT is permanently burned to BURN_ADDRESS (0x000...dEaD) in the same transaction.
 *      - Zero treasury $ELYT selling, zero admin override.
 *   2. Native HYPE top-ups (topUpWithHYPE):
 *      - Single-tx, zero-approval UX for new users and autonomous AI agents (x402).
 *      - Atomically splits msg.value by `hypeBurnBps` (immutable floor >= 5000 = 50%):
 *          * burnHype -> market-buys $ELYT via Elysium's Universal Router (Montra v4 PoolKey)
 *                        and delivers $ELYT directly to BURN_ADDRESS, verified by post-swap balance delta.
 *          * infraHype -> sent in native HYPE to `infraTreasury` (funds GPU/RPC infra with zero $ELYT selling).
 *   3. Zero custody: contract holds zero user $ELYT or HYPE balances between transactions.
 *
 * Chain 99901 verified constants (elysium-radar/config/pads.json + kb.sqlite):
 *   - ELYT:            0xDf0E34A17cdC564a129edBdf3a272a0492Ef0d4b
 *   - UniversalRouter: 0xA13f7611115752DEB2B13813BDDE16A5073e4b45
 *   - Montra Hook:     0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC
 *   - PoolKey:         (currency0=address(0), currency1=ELYT, fee=8388608, tickSpacing=200, hooks=MontraHook)
 *   - PoolId:          0xe49364dcb76efff70a1c08e361eb8b66c5c98e5292ced8244502fd4271af7314
 */

interface IERC20 {
    function balanceOf(address account) external view returns (uint256);
    function transfer(address to, uint256 value) external returns (bool);
    function transferFrom(address from, address to, uint256 value) external returns (bool);
}

interface IUniversalRouter {
    function execute(bytes calldata commands, bytes[] calldata inputs, uint256 deadline) external payable;
}

contract MnemosCreditsVault {
    // -------------------------------------------------------------------------
    // Types (exact Elysium Chain 99901 Universal Router v4 structs)
    // -------------------------------------------------------------------------
    struct PoolKey {
        address currency0;
        address currency1;
        uint24 fee;
        int24 tickSpacing;
        address hooks;
    }

    /// @dev Matches elysium-radar/packages/trade/src/route.ts EXACT_IN_SINGLE_T (6 fields incl. minHopPriceX36).
    struct ExactInputSingleParams {
        PoolKey poolKey;
        bool zeroForOne;
        uint128 amountIn;
        uint128 amountOutMinimum;
        uint256 minHopPriceX36;
        bytes hookData;
    }

    enum PaymentAsset {
        ELYT,
        HYPE
    }

    // -------------------------------------------------------------------------
    // Constants & Immutables
    // -------------------------------------------------------------------------
    address public constant BURN_ADDRESS = 0x000000000000000000000000000000000000dEaD;
    uint16 public constant BPS_DENOMINATOR = 10_000;
    /// @notice Immutable safety floor: at least 50% of every HYPE top-up ALWAYS buys & burns $ELYT.
    uint16 public constant MIN_HYPE_BURN_BPS = 5_000;
    /// @notice Upper caps so owner cannot effectively disable small top-ups via minimum thresholds.
    uint256 public constant MAX_MIN_HYPE_TOPUP = 5 ether;
    uint256 public constant MAX_MIN_ELYT_TOPUP = 1_000_000 ether;

    // Universal Router command & v4 action codes (verified against route.ts)
    bytes1 private constant CMD_SWEEP = 0x04;
    bytes1 private constant CMD_V4_SWAP = 0x10;
    bytes1 private constant ACT_SWAP_EXACT_IN_SINGLE = 0x06;
    bytes1 private constant ACT_SETTLE = 0x0b;
    bytes1 private constant ACT_TAKE = 0x0e;
    uint256 private constant OPEN_DELTA = 0;

    IERC20 public immutable elyt;
    IUniversalRouter public immutable universalRouter;
    address public immutable poolCurrency0;
    address public immutable poolCurrency1;
    uint24 public immutable poolFee;
    int24 public immutable poolTickSpacing;
    address public immutable poolHooks;
    bytes32 public immutable elytPoolId;

    // -------------------------------------------------------------------------
    // State (minimal, bounded governance — zero custody)
    // -------------------------------------------------------------------------
    address public owner;
    address public pendingOwner;
    address public infraTreasury;
    uint16 public hypeBurnBps; // [5000..10000]
    uint256 public minElytTopUp;
    uint256 public minHypeTopUp;
    bool public paused;

    uint256 public totalElytBurned;
    uint256 public totalHypeToBurn;
    uint256 public totalHypeToInfra;
    uint64 public totalTopUps;

    uint256 private _locked = 1;

    // -------------------------------------------------------------------------
    // Events (indexed by Brain `credits.ts` after 5 safe confirmations)
    // -------------------------------------------------------------------------
    event CreditsPurchased(
        address indexed payer,
        address indexed beneficiary,
        PaymentAsset indexed asset,
        uint256 paymentAmount,
        uint256 elytBurned,
        uint256 hypeToBurn,
        uint256 hypeToInfra,
        uint64 topUpNonce
    );

    event HypeBurnBpsUpdated(uint16 oldBps, uint16 newBps);
    event InfraTreasuryUpdated(address oldTreasury, address newTreasury);
    event MinTopUpsUpdated(uint256 minElyt, uint256 minHype);
    event PausedUpdated(bool paused);
    event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event StrayRescued(address indexed token, address indexed to, uint256 amount);

    // -------------------------------------------------------------------------
    // Errors
    // -------------------------------------------------------------------------
    error NotOwner();
    error NotPendingOwner();
    error Reentrant();
    error Paused();
    error ZeroAddress();
    error InvalidPoolKey();
    error InvalidBurnBps();
    error AmountTooSmall();
    error AmountOverflow();
    error InvalidSlippage();
    error DeadlineExpired();
    error SlippageExceeded();
    error TransferFailed();
    error InvalidRefund();
    error DirectEthNotAllowed();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier nonReentrant() {
        if (_locked != 1) revert Reentrant();
        _locked = 2;
        _;
        _locked = 1;
    }

    modifier whenNotPaused() {
        if (paused) revert Paused();
        _;
    }

    constructor(
        address _elyt,
        address _universalRouter,
        PoolKey memory _poolKey,
        address _infraTreasury,
        uint16 _initialHypeBurnBps,
        uint256 _minElytTopUp,
        uint256 _minHypeTopUp
    ) {
        if (_elyt == address(0) || _universalRouter == address(0) || _infraTreasury == address(0)) {
            revert ZeroAddress();
        }
        // Verify PoolKey is the native HYPE / ELYT pool (currency0 == address(0), currency1 == _elyt)
        if (_poolKey.currency0 != address(0) || _poolKey.currency1 != _elyt || _poolKey.tickSpacing <= 0) {
            revert InvalidPoolKey();
        }
        if (_initialHypeBurnBps < MIN_HYPE_BURN_BPS || _initialHypeBurnBps > BPS_DENOMINATOR) {
            revert InvalidBurnBps();
        }
        if (_minElytTopUp > MAX_MIN_ELYT_TOPUP || _minHypeTopUp > MAX_MIN_HYPE_TOPUP) {
            revert AmountOverflow();
        }

        owner = msg.sender;
        elyt = IERC20(_elyt);
        universalRouter = IUniversalRouter(_universalRouter);
        poolCurrency0 = _poolKey.currency0;
        poolCurrency1 = _poolKey.currency1;
        poolFee = _poolKey.fee;
        poolTickSpacing = _poolKey.tickSpacing;
        poolHooks = _poolKey.hooks;
        elytPoolId = keccak256(abi.encode(_poolKey));

        infraTreasury = _infraTreasury;
        hypeBurnBps = _initialHypeBurnBps;
        minElytTopUp = _minElytTopUp;
        minHypeTopUp = _minHypeTopUp;

        emit OwnershipTransferred(address(0), msg.sender);
    }

    // -------------------------------------------------------------------------
    // Public Top-Up Doors
    // -------------------------------------------------------------------------

    /**
     * @notice Top up Mnemos credits by burning $ELYT directly (100% burned forever; +15% credit bonus off-chain).
     * @param beneficiary Wallet whose Mnemos API/MCP credit balance is credited (supports funding bot wallets).
     * @param amount Exact $ELYT base units to burn (requires prior ERC-20 approve to this vault).
     */
    function topUpWithELYT(address beneficiary, uint256 amount) external nonReentrant whenNotPaused {
        if (beneficiary == address(0)) revert ZeroAddress();
        if (amount < minElytTopUp || amount == 0) revert AmountTooSmall();

        uint256 burnBefore = elyt.balanceOf(BURN_ADDRESS);
        _safeTransferFrom(elyt, msg.sender, BURN_ADDRESS, amount);
        uint256 burnAfter = elyt.balanceOf(BURN_ADDRESS);
        if (burnAfter <= burnBefore) revert TransferFailed();
        uint256 actualBurned = burnAfter - burnBefore;

        totalElytBurned += actualBurned;
        uint64 nonce = ++totalTopUps;

        emit CreditsPurchased(
            msg.sender,
            beneficiary,
            PaymentAsset.ELYT,
            actualBurned,
            actualBurned,
            0,
            0,
            nonce
        );
    }

    /**
     * @notice 1-click zero-approval credit top-up with native HYPE.
     *         Atomically market-buys & burns $ELYT with `hypeBurnBps` and sends remainder to `infraTreasury`.
     * @param beneficiary Wallet whose Mnemos API/MCP credit balance is credited.
     * @param minElytOut Strict minimum $ELYT burned (post-hook-fee); MUST be > 0 to block sandwich attacks.
     * @param deadline Unix timestamp after which the swap reverts.
     */
    function topUpWithHYPE(
        address beneficiary,
        uint256 minElytOut,
        uint256 deadline
    ) external payable nonReentrant whenNotPaused {
        if (beneficiary == address(0)) revert ZeroAddress();
        if (msg.value < minHypeTopUp || msg.value == 0) revert AmountTooSmall();
        if (minElytOut == 0 || minElytOut > type(uint128).max) revert InvalidSlippage();
        if (deadline < block.timestamp) revert DeadlineExpired();

        // Round the burn share up so the burn floor also holds for odd wei amounts.
        uint256 hypeForBurn = (msg.value * uint256(hypeBurnBps) + BPS_DENOMINATOR - 1) / BPS_DENOMINATOR;
        uint256 hypeForInfra = msg.value - hypeForBurn;
        if (hypeForBurn == 0 || hypeForBurn > type(uint128).max) revert AmountOverflow();

        // Swap native HYPE -> $ELYT via Elysium Universal Router and send output directly to BURN_ADDRESS.
        uint256 burnBefore = elyt.balanceOf(BURN_ADDRESS);
        uint256 hypeRefund = _swapHypeToBurn(hypeForBurn, uint128(minElytOut), deadline);
        hypeForBurn -= hypeRefund;
        if (hypeForBurn == 0 || hypeForBurn < hypeForInfra) revert InvalidRefund();
        uint256 burnAfter = elyt.balanceOf(BURN_ADDRESS);
        if (burnAfter < burnBefore) revert SlippageExceeded();
        uint256 actualBurned = burnAfter - burnBefore;
        if (actualBurned < minElytOut) revert SlippageExceeded();

        // Forward infra share in native HYPE (zero $ELYT touched)
        if (hypeForInfra > 0) {
            (bool ok, ) = infraTreasury.call{value: hypeForInfra}("");
            if (!ok) revert TransferFailed();
        }

        totalElytBurned += actualBurned;
        totalHypeToBurn += hypeForBurn;
        totalHypeToInfra += hypeForInfra;
        uint64 nonce = ++totalTopUps;

        if (hypeRefund > 0) {
            (bool ok, ) = msg.sender.call{value: hypeRefund}("");
            if (!ok) revert TransferFailed();
        }

        emit CreditsPurchased(
            msg.sender,
            beneficiary,
            PaymentAsset.HYPE,
            msg.value - hypeRefund,
            actualBurned,
            hypeForBurn,
            hypeForInfra,
            nonce
        );
    }

    function _swapHypeToBurn(
        uint256 hypeAmount,
        uint128 minElytOut,
        uint256 deadline
    ) internal returns (uint256 refund) {
        PoolKey memory key = PoolKey({
            currency0: poolCurrency0,
            currency1: poolCurrency1,
            fee: poolFee,
            tickSpacing: poolTickSpacing,
            hooks: poolHooks
        });

        ExactInputSingleParams memory swapParams = ExactInputSingleParams({
            poolKey: key,
            zeroForOne: true, // currency0 (native HYPE) -> currency1 ($ELYT)
            amountIn: uint128(hypeAmount),
            amountOutMinimum: minElytOut,
            minHopPriceX36: 0,
            hookData: ""
        });

        bytes memory actions = abi.encodePacked(ACT_SWAP_EXACT_IN_SINGLE, ACT_SETTLE, ACT_TAKE);
        bytes[] memory v4Params = new bytes[](3);
        v4Params[0] = abi.encode(swapParams);
        // SETTLE(currency0=HYPE, amount=OPEN_DELTA, payerIsUser=false -> pay from router balance)
        v4Params[1] = abi.encode(address(0), OPEN_DELTA, false);
        // TAKE(currency1=ELYT, recipient=BURN_ADDRESS, amount=OPEN_DELTA -> send all output to dead address)
        v4Params[2] = abi.encode(address(elyt), BURN_ADDRESS, OPEN_DELTA);

        bytes memory commands = abi.encodePacked(CMD_V4_SWAP, CMD_SWEEP);
        bytes[] memory inputs = new bytes[](2);
        inputs[0] = abi.encode(actions, v4Params);
        // Why: credits are priced from net HYPE paid. Change when: the router reports the settled input itself.
        inputs[1] = abi.encode(address(0), address(this), uint256(0));

        uint256 balanceWithoutSwap = address(this).balance - hypeAmount;
        universalRouter.execute{value: hypeAmount}(commands, inputs, deadline);
        refund = address(this).balance - balanceWithoutSwap;
        if (refund > hypeAmount) revert InvalidRefund();
    }

    // -------------------------------------------------------------------------
    // View Helpers
    // -------------------------------------------------------------------------
    function poolKey() external view returns (PoolKey memory) {
        return PoolKey(poolCurrency0, poolCurrency1, poolFee, poolTickSpacing, poolHooks);
    }

    // -------------------------------------------------------------------------
    // Minimal Bounded Governance (Ownable2Step; cannot weaken burn guarantees)
    // -------------------------------------------------------------------------
    function setHypeBurnBps(uint16 newBps) external onlyOwner {
        if (newBps < MIN_HYPE_BURN_BPS || newBps > BPS_DENOMINATOR) revert InvalidBurnBps();
        emit HypeBurnBpsUpdated(hypeBurnBps, newBps);
        hypeBurnBps = newBps;
    }

    function setInfraTreasury(address newTreasury) external onlyOwner {
        if (newTreasury == address(0)) revert ZeroAddress();
        emit InfraTreasuryUpdated(infraTreasury, newTreasury);
        infraTreasury = newTreasury;
    }

    function setMinTopUps(uint256 newMinElyt, uint256 newMinHype) external onlyOwner {
        if (newMinElyt > MAX_MIN_ELYT_TOPUP || newMinHype > MAX_MIN_HYPE_TOPUP) revert AmountOverflow();
        minElytTopUp = newMinElyt;
        minHypeTopUp = newMinHype;
        emit MinTopUpsUpdated(newMinElyt, newMinHype);
    }

    function setPaused(bool value) external onlyOwner {
        paused = value;
        emit PausedUpdated(value);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(owner, newOwner);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotPendingOwner();
        address prev = owner;
        owner = pendingOwner;
        pendingOwner = address(0);
        emit OwnershipTransferred(prev, owner);
    }

    /// @notice Recovers stray tokens accidentally sent directly to this contract (never holds user deposits).
    function rescueStray(address token, address to, uint256 amount) external onlyOwner nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        if (token == address(0)) {
            (bool ok, ) = to.call{value: amount}("");
            if (!ok) revert TransferFailed();
        } else {
            _safeTransfer(IERC20(token), to, amount);
        }
        emit StrayRescued(token, to, amount);
    }

    function _safeTransfer(IERC20 token, address to, uint256 value) internal {
        (bool ok, bytes memory data) = address(token).call(abi.encodeCall(IERC20.transfer, (to, value)));
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) revert TransferFailed();
    }

    function _safeTransferFrom(IERC20 token, address from, address to, uint256 value) internal {
        (bool ok, bytes memory data) = address(token).call(abi.encodeCall(IERC20.transferFrom, (from, to, value)));
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) revert TransferFailed();
    }

    receive() external payable {
        // Universal Router can return HYPE while the vault is executing a guarded call.
        if (msg.sender != address(universalRouter) || _locked != 2) revert DirectEthNotAllowed();
    }
}
