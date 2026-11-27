// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {LpVotes} from "../../src/LpVotes.sol";

/// @notice `LpVotes` without the factory check of `setPair`: any contract can be registered. TEST ONLY.
/// @dev Since review finding G-2 the real contract accepts only pairs of the project's factory, so a hostile
///      token can no longer be listed. The adversarial suite keeps its tests of what such a token could do if
///      it were listed (second line of defence), and this harness is how it lists one. Everything else is the
///      real contract's code.
contract LpVotesAnyToken is LpVotes {
    constructor(address initialOwner, address factory_, address[] memory pairs, uint256[] memory weights)
        LpVotes(initialOwner, factory_, pairs, weights)
    {}

    function _isFactoryPair(address pair) internal view override returns (bool) {
        return pair.code.length != 0;
    }
}
