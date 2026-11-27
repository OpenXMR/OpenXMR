// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IMorpho, Id, MarketParams, Market, Position} from "../../src/morpho-blue/interfaces/IMorpho.sol";
import {MarketParamsLib} from "../../src/morpho-blue/libraries/MarketParamsLib.sol";
import {MathLib} from "../../src/morpho-blue/libraries/MathLib.sol";
import {SharesMathLib} from "../../src/morpho-blue/libraries/SharesMathLib.sol";
import {MorphoBalancesLib} from "../../src/morpho-blue/libraries/periphery/MorphoBalancesLib.sol";
import {IPriceOracle} from "../../src/interfaces/IPriceOracle.sol";
import {OracleAdapter} from "../../src/OracleAdapter.sol";
import {KinkIrm} from "../../src/KinkIrm.sol";
import {LendRouter} from "../../src/LendRouter.sol";
import {LendLens} from "../../src/LendLens.sol";
import {MockToken} from "../mocks/MockToken.sol";
import {MockUSDT} from "../mocks/MockUSDT.sol";
import {MockPriceOracle} from "../mocks/MockPriceOracle.sol";

interface IMintable {
    function mint(address to, uint256 amount) external;
}

/// @notice Deploys the whole lending stack the way the deployer does: the vendored Morpho (from its compiled
///         artifact in `out/`), one rate model, one oracle adapter and one market per loan token
///         (0 = DAI 18 decimals, 1 = USDC 6 decimals, 2 = USDT 6 decimals without return values), the router
///         and the lens.
abstract contract Base is Test {
    using MarketParamsLib for MarketParams;
    using MathLib for uint256;
    using SharesMathLib for uint256;

    uint256 internal constant WAD = 1e18;
    uint256 internal constant ORACLE_SCALE = 1e36;
    uint256 internal constant XMR = 1e12;

    /// The starting numbers: liquidation at 66.7% (collateral worth 150% of the debt), borrow up to 50%.
    uint256 internal constant LLTV = 0.667e18;
    uint256 internal constant BORROW_LTV = 0.5e18;
    /// USD per XMR at the start of every test.
    uint256 internal constant PRICE = 150e18;

    uint256 internal constant KINK = 0.8e18;
    uint256 internal constant BASE_RATE = 0.01e18;
    uint256 internal constant RATE_AT_KINK = 0.07e18;
    uint256 internal constant RATE_AT_FULL = 1e18;

    uint256 internal constant MARKETS = 3;
    uint256 internal constant DAI = 0;
    uint256 internal constant USDC = 1;
    uint256 internal constant USDT = 2;

    address internal owner = makeAddr("timelock");
    address internal lender = makeAddr("lender");
    address internal borrower = makeAddr("borrower");
    address internal liquidator = makeAddr("liquidator");
    address internal stranger = makeAddr("stranger");

    IMorpho internal morpho;
    MockToken internal oxmr;
    MockPriceOracle internal xmrUsd;
    KinkIrm internal irm;
    LendRouter internal router;
    LendLens internal lens;

    address[MARKETS] internal loanTokens;
    uint256[MARKETS] internal units;
    OracleAdapter[MARKETS] internal adapters;
    MarketParams[MARKETS] internal mkts;
    Id[MARKETS] internal ids;

    function setUp() public virtual {
        // Requires the `forge build` output of src/morpho-blue/Morpho.sol (built with the upstream settings).
        morpho = IMorpho(deployCode("Morpho.sol:Morpho", abi.encode(owner)));

        oxmr = new MockToken("Wrapped Monero", "OXMR", 12);
        loanTokens[DAI] = address(new MockToken("Mock DAI", "DAI", 18));
        loanTokens[USDC] = address(new MockToken("Mock USDC", "USDC", 6));
        loanTokens[USDT] = address(new MockUSDT());
        units[DAI] = 1e18;
        units[USDC] = 1e6;
        units[USDT] = 1e6;

        xmrUsd = new MockPriceOracle(PRICE);
        irm = new KinkIrm(KINK, BASE_RATE, RATE_AT_KINK, RATE_AT_FULL);

        vm.startPrank(owner);
        morpho.enableIrm(address(irm));
        morpho.enableLltv(LLTV);
        vm.stopPrank();

        for (uint256 i; i < MARKETS; ++i) {
            adapters[i] = new OracleAdapter(IPriceOracle(address(xmrUsd)), address(oxmr), loanTokens[i]);
            mkts[i] = MarketParams({
                loanToken: loanTokens[i],
                collateralToken: address(oxmr),
                oracle: address(adapters[i]),
                irm: address(irm),
                lltv: LLTV
            });
            ids[i] = mkts[i].id();
            morpho.createMarket(mkts[i]);
        }

        router = new LendRouter(morpho, BORROW_LTV);
        lens = new LendLens(morpho, BORROW_LTV);
    }

    /* helpers */

    function _bal(address token, address who) internal view returns (uint256) {
        return IERC20(token).balanceOf(who);
    }

    /// Mints `amount` of `token` to `who` and approves `spender` for it (USDT-safe).
    function _fund(address token, address who, address spender, uint256 amount) internal {
        IMintable(token).mint(who, amount);
        _approve(token, who, spender, amount);
    }

    /// Sets the allowance of `spender` on `who`'s `token` to exactly `amount` (USDT-safe).
    function _approve(address token, address who, address spender, uint256 amount) internal {
        vm.startPrank(who);
        SafeERC20.forceApprove(IERC20(token), spender, amount);
        vm.stopPrank();
    }

    function _supply(uint256 i, address who, uint256 assets) internal returns (uint256 shares) {
        _fund(loanTokens[i], who, address(morpho), assets);
        vm.prank(who);
        (, shares) = morpho.supply(mkts[i], assets, 0, who, "");
    }

    function _supplyCollateral(uint256 i, address who, uint256 assets) internal {
        _fund(address(oxmr), who, address(morpho), assets);
        vm.prank(who);
        morpho.supplyCollateral(mkts[i], assets, who, "");
    }

    function _borrow(uint256 i, address who, uint256 assets) internal {
        vm.prank(who);
        morpho.borrow(mkts[i], assets, 0, who, who);
    }

    /// Debt of `who` in loan tokens, interest included, rounded up.
    function _debt(uint256 i, address who) internal view returns (uint256) {
        return MorphoBalancesLib.expectedBorrowAssets(morpho, mkts[i], who);
    }

    /// Withdrawable supply of `who` in loan tokens, interest included.
    function _supplied(uint256 i, address who) internal view returns (uint256) {
        return MorphoBalancesLib.expectedSupplyAssets(morpho, mkts[i], who);
    }

    /// Morpho's price for market `i` when 1 XMR costs `priceE18` USD.
    function _morphoPrice(uint256 i, uint256 priceE18) internal view returns (uint256) {
        return priceE18 * units[i] * 1e36 / (1e18 * XMR);
    }

    /// Value of `collateral` OXMR units in loan tokens of market `i` at `priceE18` (Morpho's rounding).
    function _value(uint256 i, uint256 collateral, uint256 priceE18) internal view returns (uint256) {
        return collateral.mulDivDown(_morphoPrice(i, priceE18), ORACLE_SCALE);
    }

    /// The documented liquidation incentive: min(1.15, 1 / (1 - 0.3 * (1 - LLTV))).
    function _lif(uint256 lltv) internal pure returns (uint256) {
        uint256 f = WAD.wDivDown(WAD - uint256(0.3e18).wMulDown(WAD - lltv));
        return f < 1.15e18 ? f : 1.15e18;
    }

    /// Morpho's health check, recomputed from public state at the current oracle price.
    function _isHealthy(uint256 i, address who) internal view returns (bool) {
        Position memory p = morpho.position(ids[i], who);
        if (p.borrowShares == 0) return true;
        Market memory m = morpho.market(ids[i]);
        uint256 borrowed = uint256(p.borrowShares).toAssetsUp(m.totalBorrowAssets, m.totalBorrowShares);
        (uint256 priceE18,) = xmrUsd.price();
        return _value(i, p.collateral, priceE18).wMulDown(LLTV) >= borrowed;
    }
}
