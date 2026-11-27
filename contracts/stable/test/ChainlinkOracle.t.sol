// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {ChainlinkOracle} from "../src/oracles/ChainlinkOracle.sol";
import {IChainlinkOracle} from "../src/interfaces/IChainlinkOracle.sol";
import {MockAggregator} from "./mocks/MockAggregator.sol";

contract ChainlinkOracleTest is Test {
    uint256 internal constant T0 = 1_700_000_000;
    MockAggregator internal feed;
    MockAggregator internal seq;
    ChainlinkOracle internal oracle; // no sequencer feed
    ChainlinkOracle internal l2Oracle; // with sequencer feed

    function setUp() public {
        vm.warp(T0);
        feed = new MockAggregator(8, 150e8);
        seq = new MockAggregator(0, 0);
        seq.setRound(1, 0, T0 - 1 days, T0 - 1 days, 1); // up for a day
        oracle = new ChainlinkOracle(address(feed), 1 hours, address(0), 0);
        l2Oracle = new ChainlinkOracle(address(feed), 1 hours, address(seq), 1 hours);
    }

    function _p(ChainlinkOracle o) internal view returns (uint256 p, bool v) {
        return o.price();
    }

    function test_validPrice_normalisesDecimals() public view {
        (uint256 p, bool v) = _p(oracle);
        assertTrue(v);
        assertEq(p, 150e18);
        assertEq(oracle.feedDecimals(), 8);
        assertEq(address(oracle.feed()), address(feed));
    }

    function test_decimals18_and20() public {
        MockAggregator f18 = new MockAggregator(18, 150e18);
        MockAggregator f20 = new MockAggregator(20, 150e20);
        (uint256 p1, bool v1) = new ChainlinkOracle(address(f18), 1 hours, address(0), 0).price();
        (uint256 p2, bool v2) = new ChainlinkOracle(address(f20), 1 hours, address(0), 0).price();
        assertTrue(v1 && v2);
        assertEq(p1, 150e18);
        assertEq(p2, 150e18);
    }

    function test_tinyAnswerRoundingToZero_invalid() public {
        MockAggregator f = new MockAggregator(20, 99);
        (uint256 p, bool v) = new ChainlinkOracle(address(f), 1 hours, address(0), 0).price();
        assertFalse(v);
        assertEq(p, 0);
    }

    function test_stale_invalid_atBoundary() public {
        vm.warp(T0 + 1 hours);
        (, bool v) = _p(oracle);
        assertTrue(v); // exactly maxStaleness is still fine
        vm.warp(T0 + 1 hours + 1);
        (uint256 p, bool v2) = _p(oracle);
        assertFalse(v2);
        assertEq(p, 0);
    }

    function test_nonPositiveAnswer_invalid() public {
        feed.setRound(2, 0, T0, T0, 2);
        (, bool v) = _p(oracle);
        assertFalse(v);
        feed.setRound(3, -5, T0, T0, 3);
        (, v) = _p(oracle);
        assertFalse(v);
    }

    function test_hugeAnswer_invalid() public {
        feed.setRound(2, int256(uint256(type(uint128).max) + 1), T0, T0, 2);
        (, bool v) = _p(oracle);
        assertFalse(v);
    }

    function test_incompleteRound_invalid() public {
        feed.setRound(2, 150e8, T0, 0, 2);
        (, bool v) = _p(oracle);
        assertFalse(v);
    }

    function test_answeredInRoundBehind_invalid() public {
        feed.setRound(5, 150e8, T0, T0, 4);
        (, bool v) = _p(oracle);
        assertFalse(v);
    }

    function test_futureTimestamp_invalid() public {
        feed.setRound(2, 150e8, T0, T0 + 1, 2);
        (, bool v) = _p(oracle);
        assertFalse(v);
    }

    function test_feedReverts_invalid() public {
        feed.setReverts(true);
        (uint256 p, bool v) = _p(oracle);
        assertFalse(v);
        assertEq(p, 0);
    }

    function test_decimalsChanged_invalid() public {
        feed.setDecimals(18);
        (, bool v) = _p(oracle);
        assertFalse(v);
    }

    function test_sequencer_up_valid() public view {
        (uint256 p, bool v) = _p(l2Oracle);
        assertTrue(v);
        assertEq(p, 150e18);
    }

    function test_sequencer_down_invalid() public {
        seq.setRound(2, 1, T0 - 10, T0 - 10, 2);
        (, bool v) = _p(l2Oracle);
        assertFalse(v);
    }

    function test_sequencer_graceAfterRecovery() public {
        seq.setRound(2, 0, T0 - 10, T0 - 10, 2); // came back 10 s ago
        (, bool v) = _p(l2Oracle);
        assertFalse(v);
        vm.warp(T0 - 10 + 1 hours); // exactly the grace period: still not enough
        feed.setRound(3, 150e8, block.timestamp, block.timestamp, 3);
        (, v) = _p(l2Oracle);
        assertFalse(v);
        vm.warp(T0 - 10 + 1 hours + 1);
        feed.setRound(4, 150e8, block.timestamp, block.timestamp, 4);
        (, v) = _p(l2Oracle);
        assertTrue(v);
    }

    function test_sequencer_noRoundYet_invalid() public {
        seq.setRound(0, 0, 0, 0, 0);
        (, bool v) = _p(l2Oracle);
        assertFalse(v);
    }

    function test_sequencer_futureStart_invalid() public {
        seq.setRound(2, 0, T0 + 5, T0 + 5, 2);
        (, bool v) = _p(l2Oracle);
        assertFalse(v);
    }

    function test_sequencer_reverts_invalid() public {
        seq.setReverts(true);
        (, bool v) = _p(l2Oracle);
        assertFalse(v);
    }

    function test_constructor_reverts() public {
        vm.expectRevert(abi.encodeWithSelector(IChainlinkOracle.NotAContract.selector, address(1)));
        new ChainlinkOracle(address(1), 1 hours, address(0), 0);
        vm.expectRevert(abi.encodeWithSelector(IChainlinkOracle.StalenessOutOfRange.selector, 59));
        new ChainlinkOracle(address(feed), 59, address(0), 0);
        vm.expectRevert(abi.encodeWithSelector(IChainlinkOracle.StalenessOutOfRange.selector, 2 days + 1));
        new ChainlinkOracle(address(feed), 2 days + 1, address(0), 0);
        vm.expectRevert(abi.encodeWithSelector(IChainlinkOracle.GracePeriodOutOfRange.selector, 1));
        new ChainlinkOracle(address(feed), 1 hours, address(0), 1);
        vm.expectRevert(abi.encodeWithSelector(IChainlinkOracle.NotAContract.selector, address(2)));
        new ChainlinkOracle(address(feed), 1 hours, address(2), 1 hours);
        vm.expectRevert(abi.encodeWithSelector(IChainlinkOracle.GracePeriodOutOfRange.selector, 0));
        new ChainlinkOracle(address(feed), 1 hours, address(seq), 0);
        vm.expectRevert(abi.encodeWithSelector(IChainlinkOracle.GracePeriodOutOfRange.selector, 1 days + 1));
        new ChainlinkOracle(address(feed), 1 hours, address(seq), 1 days + 1);
        MockAggregator weird = new MockAggregator(37, 1);
        vm.expectRevert(abi.encodeWithSelector(IChainlinkOracle.UnsupportedDecimals.selector, 37));
        new ChainlinkOracle(address(weird), 1 hours, address(0), 0);
    }

    function test_constants() public view {
        assertEq(oracle.MIN_STALENESS(), 1 minutes);
        assertEq(oracle.MAX_STALENESS(), 2 days);
        assertEq(oracle.MIN_GRACE_PERIOD(), 1 minutes);
        assertEq(oracle.MAX_GRACE_PERIOD(), 1 days);
        assertEq(oracle.MAX_FEED_DECIMALS(), 36);
        assertEq(oracle.MAX_ANSWER(), type(uint128).max);
        assertEq(oracle.maxStaleness(), 1 hours);
        assertEq(oracle.sequencerGracePeriod(), 0);
        assertEq(address(l2Oracle.sequencerUptimeFeed()), address(seq));
    }

    function testFuzz_price_neverValidWithZero(int128 answer, uint8 dec, uint32 age) public {
        dec = uint8(bound(dec, 0, 36));
        MockAggregator f = new MockAggregator(dec, answer);
        f.setRound(1, answer, T0, T0 > age ? T0 - age : 0, 1);
        ChainlinkOracle o = new ChainlinkOracle(address(f), 1 days, address(0), 0);
        (uint256 p, bool v) = o.price();
        if (v) assertGt(p, 0);
        else assertEq(p, 0);
    }
}
