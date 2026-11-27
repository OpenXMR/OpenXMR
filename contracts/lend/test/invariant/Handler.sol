// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IMorpho, Id, MarketParams, Market, Position} from "../../src/morpho-blue/interfaces/IMorpho.sol";
import {MathLib} from "../../src/morpho-blue/libraries/MathLib.sol";
import {SharesMathLib} from "../../src/morpho-blue/libraries/SharesMathLib.sol";
import {MarketParamsLib} from "../../src/morpho-blue/libraries/MarketParamsLib.sol";
import {LendRouter} from "../../src/LendRouter.sol";
import {MockPriceOracle} from "../mocks/MockPriceOracle.sol";
import {IMintable} from "../utils/Base.sol";

/// @notice Random lenders, borrowers, liquidators, a moving oracle price, time, donations and the owner's fee
///         switch, on three markets. Every property that must hold at the moment of an action is checked
///         here and recorded in `violation`; the invariant test asserts that it stays empty.
contract Handler is Test {
    using MathLib for uint256;
    using SharesMathLib for uint256;
    using MarketParamsLib for MarketParams;

    uint256 internal constant WAD = 1e18;
    uint256 internal constant ORACLE_SCALE = 1e36;
    uint256 internal constant XMR = 1e12;
    uint256 internal constant MARKETS = 3;
    uint256 internal constant ACTORS = 4;

    IMorpho internal immutable MORPHO;
    LendRouter internal immutable ROUTER;
    MockPriceOracle internal immutable ORACLE;
    IERC20 internal immutable OXMR;
    address internal immutable OWNER;
    uint256 internal immutable LLTV;
    uint256 internal immutable BORROW_LTV;
    uint256 internal immutable LIF;

    MarketParams[MARKETS] internal mkts;
    Id[MARKETS] internal ids;
    uint256[MARKETS] internal units;
    address[ACTORS] public actors;

    /// First broken property, empty while everything holds.
    string public violation;

    /// Share price of each market after the previous action, as the fraction (assets + 1) / (shares + 1e6).
    uint256[MARKETS] internal lastPriceAssets;
    uint256[MARKETS] internal lastPriceShares;

    /// True while the current action booked a bad debt (the one event that may lower the share value).
    bool internal badDebtThisCall;

    /// Ghosts for the report.
    uint256[MARKETS] public badDebtRealised;
    uint256 public liquidations;
    uint256 public refusedHealthyLiquidations;
    uint256 public borrows;
    uint256 public routerBorrows;
    uint256 public routerCloses;

    LendRouter.Permit internal noPermit;
    LendRouter.AuthorizationSig internal noAuth;

    constructor(
        IMorpho morpho_,
        LendRouter router_,
        MockPriceOracle oracle_,
        address owner_,
        MarketParams[MARKETS] memory mkts_,
        uint256[MARKETS] memory units_
    ) {
        MORPHO = morpho_;
        ROUTER = router_;
        ORACLE = oracle_;
        OXMR = IERC20(mkts_[0].collateralToken);
        OWNER = owner_;
        LLTV = mkts_[0].lltv;
        BORROW_LTV = router_.borrowLtv();
        // The documented incentive: min(1.15, 1 / (1 - 0.3 * (1 - LLTV))).
        uint256 lif = WAD.wDivDown(WAD - uint256(0.3e18).wMulDown(WAD - mkts_[0].lltv));
        LIF = lif < 1.15e18 ? lif : 1.15e18;
        for (uint256 i; i < MARKETS; ++i) {
            mkts[i] = mkts_[i];
            ids[i] = mkts_[i].id();
            units[i] = units_[i];
            lastPriceAssets[i] = 1;
            lastPriceShares[i] = 1e6;
        }
        for (uint256 a; a < ACTORS; ++a) {
            actors[a] = makeAddr(string.concat("actor", vm.toString(a)));
            vm.prank(actors[a]);
            morpho_.setAuthorization(address(router_), true);
        }
    }

    /* bookkeeping */

    function _fail(string memory what) internal {
        if (bytes(violation).length == 0) violation = what;
    }

    /// Runs after every action: the value of a supply share never goes down, except by a booked bad debt.
    modifier checked() {
        badDebtThisCall = false;
        _;
        for (uint256 i; i < MARKETS; ++i) {
            Market memory m = MORPHO.market(ids[i]);
            uint256 a = uint256(m.totalSupplyAssets) + 1;
            uint256 s = uint256(m.totalSupplyShares) + 1e6;
            if (a * lastPriceShares[i] < lastPriceAssets[i] * s && !badDebtThisCall) {
                _fail("supply share value decreased without bad debt");
            }
            lastPriceAssets[i] = a;
            lastPriceShares[i] = s;
        }
    }

    function _priceE18() internal view returns (uint256 p) {
        (p,) = ORACLE.price();
    }

    function _morphoPrice(uint256 i) internal view returns (uint256) {
        return _priceE18() * units[i] * 1e36 / (1e18 * XMR);
    }

    function _debt(uint256 i, address who) internal view returns (uint256) {
        Market memory m = MORPHO.market(ids[i]);
        return uint256(MORPHO.position(ids[i], who).borrowShares).toAssetsUp(m.totalBorrowAssets, m.totalBorrowShares);
    }

    function _collateralValue(uint256 i, address who) internal view returns (uint256) {
        return uint256(MORPHO.position(ids[i], who).collateral).mulDivDown(_morphoPrice(i), ORACLE_SCALE);
    }

    /// Morpho's health rule recomputed from public state (totals must be accrued).
    function _healthy(uint256 i, address who) internal view returns (bool) {
        if (MORPHO.position(ids[i], who).borrowShares == 0) return true;
        return _collateralValue(i, who).wMulDown(LLTV) >= _debt(i, who);
    }

    function _mintApprove(address token, address who, address spender, uint256 amount) internal {
        IMintable(token).mint(who, amount);
        vm.startPrank(who);
        SafeERC20.forceApprove(IERC20(token), spender, amount);
        vm.stopPrank();
    }

    /* lenders */

    function supply(uint256 actorSeed, uint256 marketSeed, uint256 assets) external checked {
        uint256 i = marketSeed % MARKETS;
        address who = actors[actorSeed % ACTORS];
        assets = bound(assets, 1, 1_000_000 * units[i]);
        _mintApprove(mkts[i].loanToken, who, address(MORPHO), assets);
        vm.prank(who);
        MORPHO.supply(mkts[i], assets, 0, who, "");
    }

    function withdraw(uint256 actorSeed, uint256 marketSeed, uint256 shares) external checked {
        uint256 i = marketSeed % MARKETS;
        address who = actors[actorSeed % ACTORS];
        uint256 owned = MORPHO.position(ids[i], who).supplyShares;
        if (owned == 0) return;
        shares = bound(shares, 1, owned);
        vm.prank(who);
        try MORPHO.withdraw(mkts[i], 0, shares, who, who) {} catch {}
    }

    /* borrowers */

    function supplyCollateral(uint256 actorSeed, uint256 marketSeed, uint256 assets) external checked {
        uint256 i = marketSeed % MARKETS;
        address who = actors[actorSeed % ACTORS];
        assets = bound(assets, XMR / 1000, 1000 * XMR);
        _mintApprove(address(OXMR), who, address(MORPHO), assets);
        vm.prank(who);
        MORPHO.supplyCollateral(mkts[i], assets, who, "");
    }

    /// Asks Morpho directly for anything up to 120% of what the LLTV allows. Whatever is granted must leave
    /// the position within the LLTV at the oracle price.
    function borrow(uint256 actorSeed, uint256 marketSeed, uint256 assets) external checked {
        uint256 i = marketSeed % MARKETS;
        address who = actors[actorSeed % ACTORS];
        MORPHO.accrueInterest(mkts[i]);
        uint256 room = _collateralValue(i, who).wMulDown(LLTV) * 12 / 10;
        if (room == 0) return;
        assets = bound(assets, 1, room);
        vm.prank(who);
        try MORPHO.borrow(mkts[i], assets, 0, who, who) {
            ++borrows;
            if (!_healthy(i, who)) _fail("borrowed above the LLTV");
        } catch {}
    }

    /// The same through the router: whatever is granted must leave the position within the borrow limit.
    function borrowThroughRouter(uint256 actorSeed, uint256 marketSeed, uint256 collateral, uint256 assets)
        external
        checked
    {
        uint256 i = marketSeed % MARKETS;
        address who = actors[actorSeed % ACTORS];
        collateral = bound(collateral, 0, 100 * XMR);
        MORPHO.accrueInterest(mkts[i]);
        uint256 room = (_collateralValue(i, who) + collateral.mulDivDown(_morphoPrice(i), ORACLE_SCALE)) * 8 / 10;
        if (room == 0) return;
        assets = bound(assets, 1, room);
        _mintApprove(address(OXMR), who, address(ROUTER), collateral);
        vm.prank(who);
        try ROUTER.supplyCollateralAndBorrow(mkts[i], collateral, assets, who, noPermit, noAuth) {
            ++routerBorrows;
            if (_debt(i, who) > _collateralValue(i, who).wMulDown(BORROW_LTV)) {
                _fail("router lent above the borrow limit");
            }
        } catch {}
    }

    function repay(uint256 actorSeed, uint256 marketSeed, uint256 shares) external checked {
        uint256 i = marketSeed % MARKETS;
        address who = actors[actorSeed % ACTORS];
        uint256 owed = MORPHO.position(ids[i], who).borrowShares;
        if (owed == 0) return;
        shares = bound(shares, 1, owed);
        MORPHO.accrueInterest(mkts[i]);
        Market memory m = MORPHO.market(ids[i]);
        _mintApprove(
            mkts[i].loanToken, who, address(MORPHO), shares.toAssetsUp(m.totalBorrowAssets, m.totalBorrowShares)
        );
        vm.prank(who);
        MORPHO.repay(mkts[i], 0, shares, who, "");
    }

    function closeThroughRouter(uint256 actorSeed, uint256 marketSeed) external checked {
        uint256 i = marketSeed % MARKETS;
        address who = actors[actorSeed % ACTORS];
        MORPHO.accrueInterest(mkts[i]);
        _mintApprove(mkts[i].loanToken, who, address(ROUTER), _debt(i, who));
        vm.prank(who);
        try ROUTER.repayAndWithdrawCollateral(mkts[i], type(uint256).max, type(uint256).max, who, noPermit, noAuth) {
            ++routerCloses;
            Position memory p = MORPHO.position(ids[i], who);
            if (p.borrowShares != 0 || p.collateral != 0) _fail("router close left something behind");
        } catch {
            _fail("router close reverted");
        }
    }

    /// Whatever collateral Morpho lets out must leave the position within the LLTV.
    function withdrawCollateral(uint256 actorSeed, uint256 marketSeed, uint256 assets) external checked {
        uint256 i = marketSeed % MARKETS;
        address who = actors[actorSeed % ACTORS];
        uint256 locked = MORPHO.position(ids[i], who).collateral;
        if (locked == 0) return;
        assets = bound(assets, 1, locked);
        vm.prank(who);
        try MORPHO.withdrawCollateral(mkts[i], assets, who, who) {
            if (!_healthy(i, who)) _fail("collateral withdrawn below the LLTV");
        } catch {}
    }

    /* liquidators */

    /// Tries to liquidate. A healthy position must be refused; for an unhealthy one the collateral received
    /// must be worth at most `repaid * LIF` at the oracle price.
    function liquidate(uint256 liquidatorSeed, uint256 borrowerSeed, uint256 marketSeed, uint256 seized, bool all)
        external
        checked
    {
        uint256 i = marketSeed % MARKETS;
        address who = actors[borrowerSeed % ACTORS];
        address liquidator = actors[liquidatorSeed % ACTORS];
        Position memory p = MORPHO.position(ids[i], who);
        if (p.collateral == 0 || p.borrowShares == 0) return;
        seized = all ? p.collateral : bound(seized, 1, p.collateral);

        MORPHO.accrueInterest(mkts[i]);
        bool healthy = _healthy(i, who);
        Market memory beforeM = MORPHO.market(ids[i]);
        _mintApprove(mkts[i].loanToken, liquidator, address(MORPHO), _debt(i, who) + units[i]);

        vm.prank(liquidator);
        try MORPHO.liquidate(mkts[i], who, seized, 0, "") returns (uint256 seizedAssets, uint256 repaidAssets) {
            ++liquidations;
            if (healthy) _fail("a healthy position was liquidated");
            if (seizedAssets.mulDivDown(_morphoPrice(i), ORACLE_SCALE) > repaidAssets.wMulDown(LIF)) {
                _fail("liquidator received more than the documented incentive");
            }
            Market memory afterM = MORPHO.market(ids[i]);
            uint256 loss = beforeM.totalSupplyAssets - afterM.totalSupplyAssets;
            if (loss != 0) {
                if (MORPHO.position(ids[i], who).collateral != 0) _fail("bad debt booked while collateral remains");
                badDebtThisCall = true;
                badDebtRealised[i] += loss;
            }
        } catch {
            if (healthy) ++refusedHealthyLiquidations;
        }
        // Give the leftover allowance back so the next call starts clean.
        vm.startPrank(liquidator);
        SafeERC20.forceApprove(IERC20(mkts[i].loanToken), address(MORPHO), 0);
        vm.stopPrank();
    }

    /* the world */

    /// Moves the XMR price between -40% and +25% (crashes are the interesting case), inside 5..2000 USD.
    function movePrice(uint256 seed) external checked {
        uint256 p = _priceE18() * bound(seed, 60, 125) / 100;
        if (p < 5e18) p = 5e18;
        if (p > 2000e18) p = 2000e18;
        ORACLE.set(p, true);
    }

    /// Lets up to 60 days pass and accrues interest everywhere.
    function passTime(uint256 seed) external checked {
        skip(bound(seed, 1, 60 days));
        for (uint256 i; i < MARKETS; ++i) {
            MORPHO.accrueInterest(mkts[i]);
        }
    }

    /// Someone sends loan tokens or OXMR straight to the contract.
    function donate(uint256 marketSeed, uint256 amount, bool collateral) external checked {
        uint256 i = marketSeed % MARKETS;
        address token = collateral ? address(OXMR) : mkts[i].loanToken;
        amount = bound(amount, 1, collateral ? 100 * XMR : 100_000 * units[i]);
        IMintable(token).mint(address(this), amount);
        SafeERC20.safeTransfer(IERC20(token), address(MORPHO), amount);
    }

    /// The owner turns the fee switch of a market anywhere between 0 and 25%.
    function setFee(uint256 marketSeed, uint256 fee) external checked {
        uint256 i = marketSeed % MARKETS;
        fee = bound(fee, 0, 0.25e18);
        if (fee == MORPHO.market(ids[i]).fee) return;
        vm.prank(OWNER);
        MORPHO.setFee(mkts[i], fee);
    }
}
