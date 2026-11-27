// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {
    IMorpho,
    Id,
    MarketParams,
    Market,
    Position,
    Authorization,
    Signature
} from "./morpho-blue/interfaces/IMorpho.sol";
import {IOracle} from "./morpho-blue/interfaces/IOracle.sol";
import {MarketParamsLib} from "./morpho-blue/libraries/MarketParamsLib.sol";
import {MathLib} from "./morpho-blue/libraries/MathLib.sol";
import {SharesMathLib} from "./morpho-blue/libraries/SharesMathLib.sol";
import {ORACLE_PRICE_SCALE} from "./morpho-blue/libraries/ConstantsLib.sol";

/// @title LendRouter
/// @notice One-transaction flows on top of the Morpho market, always for the caller's own position:
///         supply with permit, lock collateral and borrow, repay and take collateral back.
/// @dev Why it exists: Morpho needs `approve` + `supplyCollateral` + `borrow` (three transactions) and has
///      one risk limit per market (the liquidation LTV, "LLTV"): directly on Morpho a position may borrow
///      right up to the point of liquidation. This router adds the owner's lower *borrow* limit
///      (`borrowLtv`, e.g. 50%): after a borrow or a collateral withdrawal made through it, the debt must be
///      at most `collateral value * borrowLtv`. The limit protects users of the app from opening a position
///      that is liquidated minutes later. It is not a protocol limit: anyone can call Morpho directly and
///      borrow up to the LLTV.
///      Rules that keep the router harmless even though borrowers authorise it on Morpho:
///      - every Morpho call uses `msg.sender` as `onBehalf`; there is no parameter to name another account;
///      - tokens are pulled from `msg.sender` only and the router keeps nothing of what it pulls (tokens sent
///        to it by a plain transfer are lost);
///      - no owner, no storage besides the reentrancy flag, no upgrade path.
///      Fee-on-transfer and rebasing tokens are not supported (Morpho would pull more than the router
///      received and the call reverts).
contract LendRouter is ReentrancyGuard {
    using SafeERC20 for IERC20;
    using MarketParamsLib for MarketParams;
    using MathLib for uint256;
    using SharesMathLib for uint256;

    /// @notice An ERC-2612 permit for the token of the call, spender = this router. `deadline == 0` means
    ///         "no permit, the allowance already exists".
    struct Permit {
        uint256 value;
        uint256 deadline;
        uint8 v;
        bytes32 r;
        bytes32 s;
    }

    /// @notice A Morpho `Authorization` signature that authorises this router for the caller
    ///         (`authorizer = msg.sender`, `authorized = router`, `isAuthorized = true`, the caller's current
    ///         Morpho nonce, this deadline). `deadline == 0` means "none, already authorised".
    struct AuthorizationSig {
        uint256 deadline;
        uint8 v;
        bytes32 r;
        bytes32 s;
    }

    /// @notice Lowest accepted `borrowLtv` (1%).
    uint256 public constant MIN_BORROW_LTV = 0.01e18;

    /// @notice Highest accepted `borrowLtv` (90%).
    uint256 public constant MAX_BORROW_LTV = 0.9e18;

    /// @notice The Morpho market contract.
    IMorpho public immutable morpho;

    /// @notice Highest debt / collateral value (WAD) a position may have after borrowing or withdrawing
    ///         collateral through this router.
    uint256 public immutable borrowLtv;

    /// @notice An address argument was zero.
    error ZeroAddress();

    /// @notice `borrowLtv` is outside `MIN_BORROW_LTV..MAX_BORROW_LTV`.
    error InvalidBorrowLtv();

    /// @notice The call would do nothing.
    error NothingToDo();

    /// @notice The receiver is this router, where tokens would be stuck.
    error InvalidReceiver();

    /// @notice The position would end above the router's borrow limit.
    error AboveBorrowLtv(uint256 borrowedAssets, uint256 maxBorrowAssets);

    /// @param morpho_ The Morpho market contract.
    /// @param borrowLtv_ Borrow limit (WAD), e.g. `0.5e18` for 50%.
    constructor(IMorpho morpho_, uint256 borrowLtv_) {
        if (address(morpho_) == address(0)) revert ZeroAddress();
        if (borrowLtv_ < MIN_BORROW_LTV || borrowLtv_ > MAX_BORROW_LTV) revert InvalidBorrowLtv();
        morpho = morpho_;
        borrowLtv = borrowLtv_;
    }

    /// @notice Supplies `assets` of the market's loan token to earn interest, for the caller.
    /// @dev Callable by anyone, for their own position only. Needs an allowance to this router or `permit`.
    /// @param marketParams The market.
    /// @param assets Loan-token amount to supply.
    /// @param permit Optional ERC-2612 permit of the loan token (`deadline == 0` to skip).
    /// @return shares Supply shares credited to the caller.
    function supply(MarketParams calldata marketParams, uint256 assets, Permit calldata permit)
        external
        nonReentrant
        returns (uint256 shares)
    {
        if (assets == 0) revert NothingToDo();
        _pull(marketParams.loanToken, assets, permit);
        (, shares) = morpho.supply(marketParams, assets, 0, msg.sender, "");
    }

    /// @notice Locks collateral and/or borrows, for the caller; afterwards the position must be within
    ///         `borrowLtv` at the oracle price.
    /// @dev Callable by anyone, for their own position only. Borrowing needs the caller to have authorised
    ///      this router on Morpho (`setAuthorization`, or `authorization` here). Reverts when the oracle
    ///      has no valid price and `borrowAssets > 0`.
    /// @param marketParams The market.
    /// @param collateralAssets Collateral to lock (0 for none).
    /// @param borrowAssets Loan-token amount to borrow (0 for none).
    /// @param receiver Receives the borrowed tokens.
    /// @param collateralPermit Optional ERC-2612 permit of the collateral token.
    /// @param authorization Optional Morpho authorisation signature for this router.
    /// @return borrowShares Borrow shares added to the caller's position.
    function supplyCollateralAndBorrow(
        MarketParams calldata marketParams,
        uint256 collateralAssets,
        uint256 borrowAssets,
        address receiver,
        Permit calldata collateralPermit,
        AuthorizationSig calldata authorization
    ) external nonReentrant returns (uint256 borrowShares) {
        if (collateralAssets == 0 && borrowAssets == 0) revert NothingToDo();
        if (receiver == address(this)) revert InvalidReceiver();

        if (collateralAssets != 0) {
            _pull(marketParams.collateralToken, collateralAssets, collateralPermit);
            morpho.supplyCollateral(marketParams, collateralAssets, msg.sender, "");
        }
        if (borrowAssets != 0) {
            _authorize(authorization);
            (, borrowShares) = morpho.borrow(marketParams, borrowAssets, 0, msg.sender, receiver);
            _requireWithinBorrowLtv(marketParams);
        }
    }

    /// @notice Repays debt and/or takes collateral back, for the caller; if debt remains after a collateral
    ///         withdrawal the position must be within `borrowLtv` at the oracle price.
    /// @dev Callable by anyone, for their own position only. Withdrawing collateral needs the caller to have
    ///      authorised this router on Morpho. `type(uint256).max` means "all" for either amount; a repayment of
    ///      the debt or more repays exactly the debt, by shares, so no dust is left and nothing extra is taken.
    ///      A plain repayment never reads the oracle. `receiver` must not be this router.
    /// @param marketParams The market.
    /// @param repayAssets Loan-token amount to repay (0 for none; the debt or more, e.g. max, for all of it).
    /// @param collateralAssets Collateral to withdraw (0 for none, max for all of it).
    /// @param receiver Receives the collateral.
    /// @param loanPermit Optional ERC-2612 permit of the loan token (its `value` must cover the repayment).
    /// @param authorization Optional Morpho authorisation signature for this router.
    /// @return repaidAssets Loan tokens taken from the caller.
    /// @return withdrawnCollateral Collateral sent to `receiver`.
    function repayAndWithdrawCollateral(
        MarketParams calldata marketParams,
        uint256 repayAssets,
        uint256 collateralAssets,
        address receiver,
        Permit calldata loanPermit,
        AuthorizationSig calldata authorization
    ) external nonReentrant returns (uint256 repaidAssets, uint256 withdrawnCollateral) {
        if (repayAssets == 0 && collateralAssets == 0) revert NothingToDo();
        if (receiver == address(this)) revert InvalidReceiver();
        Id id = marketParams.id();

        if (repayAssets != 0) repaidAssets = _repay(marketParams, id, repayAssets, loanPermit);

        if (collateralAssets != 0) {
            withdrawnCollateral =
                collateralAssets == type(uint256).max ? morpho.position(id, msg.sender).collateral : collateralAssets;
            if (withdrawnCollateral != 0) {
                _authorize(authorization);
                morpho.withdrawCollateral(marketParams, withdrawnCollateral, msg.sender, receiver);
                _requireWithinBorrowLtv(marketParams);
            }
        }
    }

    /// @dev Repays `repayAssets`, or the whole debt by shares when `repayAssets` is at least the debt (so an
    ///      amount that became too large because someone else repaid a little first cannot make the call fail).
    function _repay(MarketParams calldata marketParams, Id id, uint256 repayAssets, Permit calldata loanPermit)
        private
        returns (uint256 repaidAssets)
    {
        morpho.accrueInterest(marketParams);
        uint256 shares = morpho.position(id, msg.sender).borrowShares;
        if (shares == 0) return 0;
        Market memory m = morpho.market(id);
        uint256 debt = shares.toAssetsUp(m.totalBorrowAssets, m.totalBorrowShares);

        if (repayAssets >= debt) {
            repaidAssets = debt;
            _pull(marketParams.loanToken, debt, loanPermit);
            morpho.repay(marketParams, 0, shares, msg.sender, "");
        } else {
            repaidAssets = repayAssets;
            _pull(marketParams.loanToken, repayAssets, loanPermit);
            morpho.repay(marketParams, repayAssets, 0, msg.sender, "");
        }
    }

    /// @dev Uses the permit if one is given, pulls `amount` of `token` from the caller and approves Morpho
    ///      for exactly that amount. A permit that fails (for example because someone already submitted it)
    ///      is ignored: the transfer decides.
    function _pull(address token, uint256 amount, Permit calldata permit) private {
        if (permit.deadline != 0) {
            try IERC20Permit(token)
                .permit(msg.sender, address(this), permit.value, permit.deadline, permit.v, permit.r, permit.s) {}
                catch {}
        }
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        IERC20(token).forceApprove(address(morpho), amount);
    }

    /// @dev Submits the caller's authorisation signature to Morpho unless the router is already authorised.
    ///      A failing submission is ignored: Morpho's own authorisation check decides.
    function _authorize(AuthorizationSig calldata authorization) private {
        if (authorization.deadline == 0 || morpho.isAuthorized(msg.sender, address(this))) return;
        Authorization memory a = Authorization({
            authorizer: msg.sender,
            authorized: address(this),
            isAuthorized: true,
            nonce: morpho.nonce(msg.sender),
            deadline: authorization.deadline
        });
        try morpho.setAuthorizationWithSig(
            a, Signature({v: authorization.v, r: authorization.r, s: authorization.s})
        ) {}
            catch {}
    }

    /// @dev Morpho's own health check (`_isHealthy`) with `borrowLtv` in place of the market's LLTV. Called
    ///      right after a Morpho call that accrued interest, so the stored totals are current.
    function _requireWithinBorrowLtv(MarketParams calldata marketParams) private view {
        Id id = marketParams.id();
        Position memory p = morpho.position(id, msg.sender);
        if (p.borrowShares == 0) return;
        Market memory m = morpho.market(id);

        uint256 borrowed = uint256(p.borrowShares).toAssetsUp(m.totalBorrowAssets, m.totalBorrowShares);
        uint256 maxBorrow = uint256(p.collateral).mulDivDown(IOracle(marketParams.oracle).price(), ORACLE_PRICE_SCALE)
            .wMulDown(borrowLtv);
        if (borrowed > maxBorrow) revert AboveBorrowLtv(borrowed, maxBorrow);
    }
}
