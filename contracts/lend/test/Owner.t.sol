// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Id, MarketParams, Market} from "../src/morpho-blue/interfaces/IMorpho.sol";
import {EventsLib} from "../src/morpho-blue/libraries/EventsLib.sol";
import {MathLib} from "../src/morpho-blue/libraries/MathLib.sol";
import {MarketParamsLib} from "../src/morpho-blue/libraries/MarketParamsLib.sol";
import {KinkIrm} from "../src/KinkIrm.sol";
import {Base} from "./utils/Base.sol";

/// @notice Exactly what the owner of the vendored market (the governance timelock) can and cannot do.
contract OwnerTest is Base {
    using MathLib for uint256;
    using MarketParamsLib for MarketParams;

    address internal treasury = makeAddr("treasury");

    function test_ownerCanEnableRateModelsAndLltvs_nobodyElseCan() public {
        KinkIrm other = new KinkIrm(0.9e18, 0, 0.05e18, 2e18);

        vm.startPrank(stranger);
        vm.expectRevert(bytes("not owner"));
        morpho.enableIrm(address(other));
        vm.expectRevert(bytes("not owner"));
        morpho.enableLltv(0.5e18);
        vm.expectRevert(bytes("not owner"));
        morpho.setFee(mkts[DAI], 0.1e18);
        vm.expectRevert(bytes("not owner"));
        morpho.setFeeRecipient(stranger);
        vm.expectRevert(bytes("not owner"));
        morpho.setOwner(stranger);
        vm.stopPrank();

        vm.startPrank(owner);
        morpho.enableIrm(address(other));
        morpho.enableLltv(0.5e18);
        assertTrue(morpho.isIrmEnabled(address(other)));
        assertTrue(morpho.isLltvEnabled(0.5e18));

        vm.expectRevert(bytes("already set"));
        morpho.enableIrm(address(other));
        vm.expectRevert(bytes("already set"));
        morpho.enableLltv(0.5e18);
        vm.expectRevert(bytes("max LLTV exceeded"));
        morpho.enableLltv(1e18);
        vm.stopPrank();
    }

    /// Enabling new options never changes a market that exists: its parameters are its identity.
    function test_ownerCannotChangeAnExistingMarketsRiskParameters() public {
        vm.startPrank(owner);
        morpho.enableLltv(0.9e18);
        morpho.enableIrm(address(0));
        vm.stopPrank();

        for (uint256 i; i < MARKETS; ++i) {
            MarketParams memory p = morpho.idToMarketParams(ids[i]);
            assertEq(p.lltv, LLTV);
            assertEq(p.irm, address(irm));
            assertEq(p.oracle, address(adapters[i]));
        }

        // A market with another LLTV is another market with its own money.
        MarketParams memory riskier = mkts[DAI];
        riskier.lltv = 0.9e18;
        morpho.createMarket(riskier);
        assertTrue(Id.unwrap(riskier.id()) != Id.unwrap(ids[DAI]));
        _supply(DAI, lender, 1000e18);
        assertEq(morpho.market(riskier.id()).totalSupplyAssets, 0);
    }

    function test_ownerCannotMoveUserFunds() public {
        _supply(DAI, lender, 100_000e18);
        _supplyCollateral(DAI, borrower, 10 * XMR);

        vm.startPrank(owner);
        vm.expectRevert(bytes("unauthorized"));
        morpho.withdraw(mkts[DAI], 1e18, 0, lender, owner);
        vm.expectRevert(bytes("unauthorized"));
        morpho.withdrawCollateral(mkts[DAI], XMR, borrower, owner);
        vm.expectRevert(bytes("unauthorized"));
        morpho.borrow(mkts[DAI], 1e18, 0, borrower, owner);
        vm.stopPrank();
    }

    /// The fee switch: off by default, at most 25% of the interest, paid as supply shares.
    function test_feeSwitch() public {
        for (uint256 i; i < MARKETS; ++i) {
            assertEq(morpho.market(ids[i]).fee, 0);
        }

        vm.startPrank(owner);
        vm.expectRevert(bytes("max fee exceeded"));
        morpho.setFee(mkts[DAI], 0.25e18 + 1);
        MarketParams memory unknown = mkts[DAI];
        unknown.lltv = 0.123e18;
        vm.expectRevert(bytes("market not created"));
        morpho.setFee(unknown, 0.1e18);

        morpho.setFeeRecipient(treasury);
        vm.expectEmit(address(morpho));
        emit EventsLib.SetFee(ids[DAI], 0.1e18);
        morpho.setFee(mkts[DAI], 0.1e18);
        vm.expectRevert(bytes("already set"));
        morpho.setFee(mkts[DAI], 0.1e18);
        vm.stopPrank();
        assertEq(morpho.market(ids[DAI]).fee, 0.1e18);
        assertEq(morpho.market(ids[USDC]).fee, 0, "fees are per market");

        _supply(DAI, lender, 100_000e18);
        _supplyCollateral(DAI, borrower, 1000 * XMR);
        _borrow(DAI, borrower, 50_000e18);
        skip(365 days);
        morpho.accrueInterest(mkts[DAI]);

        uint256 interest = uint256(50_000e18).wMulDown(irm.rateAt(0.5e18).wTaylorCompounded(365 days));
        Market memory m = morpho.market(ids[DAI]);
        assertEq(m.totalSupplyAssets, 100_000e18 + interest);
        // 10% of the interest to the treasury, 90% to the lender (dust to the virtual shares).
        assertApproxEqRel(_supplied(DAI, treasury), interest / 10, 1e12);
        assertApproxEqRel(_supplied(DAI, lender), 100_000e18 + interest * 9 / 10, 1e12);
        assertLe(_supplied(DAI, treasury) + _supplied(DAI, lender), m.totalSupplyAssets);
    }

    function test_ownershipCanBeTransferredOrGivenUpForGood() public {
        address next = makeAddr("next");
        vm.startPrank(owner);
        vm.expectRevert(bytes("already set"));
        morpho.setOwner(owner);
        vm.expectEmit(address(morpho));
        emit EventsLib.SetOwner(next);
        morpho.setOwner(next);
        vm.expectRevert(bytes("not owner"));
        morpho.enableLltv(0.5e18);
        vm.stopPrank();

        // Setting the owner to the zero address removes the role for ever: no new LLTV, rate model or fee.
        vm.prank(next);
        morpho.setOwner(address(0));
        assertEq(morpho.owner(), address(0));
        vm.prank(next);
        vm.expectRevert(bytes("not owner"));
        morpho.setFee(mkts[DAI], 0.1e18);

        // The existing markets keep working without an owner.
        _supply(DAI, lender, 1000e18);
        _supplyCollateral(DAI, borrower, 10 * XMR);
        _borrow(DAI, borrower, 500e18);
    }

    /// Anyone may create a market, but only from enabled rate models and LLTVs. Markets created by strangers
    /// (any tokens, any oracle) share nothing with ours; the app must only ever show the known market ids.
    function test_marketCreationIsPermissionlessWithinEnabledOptions() public {
        MarketParams memory p = mkts[DAI];
        vm.startPrank(stranger);
        vm.expectRevert(bytes("market already created"));
        morpho.createMarket(p);

        p.irm = address(0xdead);
        vm.expectRevert(bytes("IRM not enabled"));
        morpho.createMarket(p);

        p = mkts[DAI];
        p.lltv = 0.9e18;
        vm.expectRevert(bytes("LLTV not enabled"));
        morpho.createMarket(p);

        p = mkts[DAI];
        p.oracle = address(0xbad);
        morpho.createMarket(p);
        vm.stopPrank();
        assertEq(morpho.market(p.id()).lastUpdate, block.timestamp);
        assertTrue(Id.unwrap(p.id()) != Id.unwrap(ids[DAI]));
    }
}
