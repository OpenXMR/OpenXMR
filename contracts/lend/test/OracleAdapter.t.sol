// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IPriceOracle} from "../src/interfaces/IPriceOracle.sol";
import {OracleAdapter} from "../src/OracleAdapter.sol";
import {MockToken} from "./mocks/MockToken.sol";
import {MockUSDT} from "./mocks/MockUSDT.sol";
import {MockPriceOracle} from "./mocks/MockPriceOracle.sol";

contract OracleAdapterTest is Test {
    MockPriceOracle internal source;
    MockToken internal oxmr;
    MockToken internal dai;
    MockToken internal usdc;
    MockUSDT internal usdt;

    function setUp() public {
        source = new MockPriceOracle(150e18);
        oxmr = new MockToken("Wrapped Monero", "OXMR", 12);
        dai = new MockToken("DAI", "DAI", 18);
        usdc = new MockToken("USDC", "USDC", 6);
        usdt = new MockUSDT();
    }

    function _adapter(address loan) internal returns (OracleAdapter) {
        return new OracleAdapter(IPriceOracle(address(source)), address(oxmr), loan);
    }

    function test_constructor_storesArguments() public {
        OracleAdapter a = _adapter(address(dai));
        assertEq(address(a.source()), address(source));
        assertEq(a.collateralToken(), address(oxmr));
        assertEq(a.loanToken(), address(dai));
        assertEq(a.scale(), 1e24);
        assertEq(_adapter(address(usdc)).scale(), 1e12);
        assertEq(_adapter(address(usdt)).scale(), 1e12);
    }

    function test_constructor_revertsOnZeroAddress() public {
        vm.expectRevert(OracleAdapter.ZeroAddress.selector);
        new OracleAdapter(IPriceOracle(address(0)), address(oxmr), address(dai));
        vm.expectRevert(OracleAdapter.ZeroAddress.selector);
        new OracleAdapter(IPriceOracle(address(source)), address(0), address(dai));
        vm.expectRevert(OracleAdapter.ZeroAddress.selector);
        new OracleAdapter(IPriceOracle(address(source)), address(oxmr), address(0));
    }

    function test_constructor_revertsWhenCollateralIsNot12Decimals() public {
        vm.expectRevert(abi.encodeWithSelector(OracleAdapter.UnsupportedDecimals.selector, address(dai), 18));
        new OracleAdapter(IPriceOracle(address(source)), address(dai), address(usdc));
    }

    function test_constructor_revertsOnLoanDecimalsOutOfRange() public {
        MockToken five = new MockToken("FIVE", "FIVE", 5);
        MockToken nineteen = new MockToken("NINETEEN", "NINETEEN", 19);
        vm.expectRevert(abi.encodeWithSelector(OracleAdapter.UnsupportedDecimals.selector, address(five), 5));
        new OracleAdapter(IPriceOracle(address(source)), address(oxmr), address(five));
        vm.expectRevert(abi.encodeWithSelector(OracleAdapter.UnsupportedDecimals.selector, address(nineteen), 19));
        new OracleAdapter(IPriceOracle(address(source)), address(oxmr), address(nineteen));
    }

    /// 1 XMR = 150 USD: 1e12 OXMR units are worth 150e18 DAI units and 150e6 USDC / USDT units, exactly.
    function test_price_exactForEveryLoanToken() public {
        OracleAdapter d = _adapter(address(dai));
        OracleAdapter c = _adapter(address(usdc));
        OracleAdapter t = _adapter(address(usdt));
        assertEq(d.price(), 150e18 * 1e24);
        assertEq(c.price(), 150e18 * 1e12);
        assertEq(t.price(), 150e18 * 1e12);
        // Morpho's valuation: collateral * price / 1e36.
        assertEq(1e12 * d.price() / 1e36, 150e18);
        assertEq(1e12 * c.price() / 1e36, 150e6);
        assertEq(1e12 * t.price() / 1e36, 150e6);
        // One piconero at 150 USD is 150e6 DAI wei and rounds to zero in USDC.
        assertEq(1 * d.price() / 1e36, 150e6);
        assertEq(1 * c.price() / 1e36, 0);
    }

    function test_price_revertsWhenSourceInvalid() public {
        OracleAdapter a = _adapter(address(dai));
        source.set(150e18, false);
        vm.expectRevert(OracleAdapter.OracleInvalid.selector);
        a.price();
    }

    function test_price_revertsWhenSourceReturnsZero() public {
        OracleAdapter a = _adapter(address(dai));
        source.set(0, true);
        vm.expectRevert(OracleAdapter.OracleInvalid.selector);
        a.price();
    }

    function test_price_revertsWhenSourceReverts() public {
        OracleAdapter a = _adapter(address(dai));
        source.setReverts(true);
        vm.expectRevert(bytes("MockPriceOracle: revert"));
        a.price();
    }

    function test_price_revertsAboveMaximum() public {
        OracleAdapter a = _adapter(address(dai));
        source.set(1e27, true);
        assertEq(a.price(), 1e27 * 1e24);
        source.set(1e27 + 1, true);
        vm.expectRevert(abi.encodeWithSelector(OracleAdapter.PriceTooHigh.selector, 1e27 + 1));
        a.price();
    }

    /// The adapter is a pure multiplication: no rounding for any price and any supported decimals.
    function testFuzz_price_isExactMultiple(uint256 priceE18, uint8 loanDecimals) public {
        priceE18 = bound(priceE18, 1, 1e27);
        loanDecimals = uint8(bound(loanDecimals, 6, 18));
        MockToken loan = new MockToken("L", "L", loanDecimals);
        OracleAdapter a = _adapter(address(loan));
        source.set(priceE18, true);

        uint256 p = a.price();
        assertEq(p, priceE18 * 10 ** (uint256(loanDecimals) + 6));
        assertEq(p % a.scale(), 0);
        assertEq(p / a.scale(), priceE18);
    }

    /// Morpho's valuation of any collateral amount equals the plain-arithmetic value
    /// `collateral [1e-12 XMR] * price [USD/XMR, 1e18] * 10^loanDecimals / 1e30`, rounded down.
    function testFuzz_collateralValue_matchesIndependentFormula(
        uint256 collateral,
        uint256 priceE18,
        uint8 loanDecimals
    ) public {
        collateral = bound(collateral, 0, 18_500_000 * 1e12 * 1000);
        priceE18 = bound(priceE18, 1, 1e27);
        loanDecimals = uint8(bound(loanDecimals, 6, 18));
        MockToken loan = new MockToken("L", "L", loanDecimals);
        OracleAdapter a = _adapter(address(loan));
        source.set(priceE18, true);

        uint256 morphoValue = collateral * a.price() / 1e36;
        uint256 expected = Math.mulDiv(collateral * priceE18, 10 ** uint256(loanDecimals), 1e30);
        assertEq(morphoValue, expected);
    }

    /// Morpho's `collateral * price` cannot overflow for any OXMR amount that can exist, at the highest price.
    function test_noOverflowAtExtremes() public {
        OracleAdapter a = _adapter(address(dai));
        source.set(1e27, true);
        uint256 allMoneroTimesAThousand = 18_500_000 * 1e12 * 1000;
        assertEq(allMoneroTimesAThousand * a.price() / 1e36, 18_500_000 * 1000 * 1e9 * 1e18);
    }
}
