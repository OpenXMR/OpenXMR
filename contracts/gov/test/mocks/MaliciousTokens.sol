// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ILpVotes} from "../../src/interfaces/ILpVotes.sol";

/// @notice "LP tokens" that misbehave, to show what a wrongly registered token can and cannot do to `LpVotes`.
/// @dev Test fixtures only, never deployed.

/// @dev Keeps 1% of every transfer (the receiver gets less than the amount sent).
contract FeeOnTransferToken is ERC20("Fee On Transfer", "FOT") {
    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from == address(0) || to == address(0)) {
            super._update(from, to, value);
            return;
        }
        uint256 fee = value / 100;
        super._update(from, address(0xFEE), fee);
        super._update(from, to, value - fee);
    }
}

/// @dev `transferFrom` reports success without moving anything.
contract LyingToken is ERC20("Lying", "LIE") {
    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function transferFrom(address, address, uint256) public pure override returns (bool) {
        return true;
    }
}

/// @dev Moves nothing but pretends, in `balanceOf`, that every `transferFrom` arrived: free stakes of this token.
contract FakeBalanceToken {
    mapping(address account => uint256) public balanceOf;

    function transferFrom(address, address to, uint256 value) external returns (bool) {
        balanceOf[to] += value;
        return true;
    }

    function transfer(address, uint256 value) external returns (bool) {
        balanceOf[msg.sender] -= value;
        return true;
    }
}

/// @dev While `failing` is set, `transfer` and `transferFrom` return `false` instead of reverting.
contract FalseReturningToken is ERC20("False Returning", "FALSE") {
    bool public failing;

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function setFailing(bool failing_) external {
        failing = failing_;
    }

    function transfer(address to, uint256 value) public override returns (bool) {
        if (failing) return false;
        return super.transfer(to, value);
    }

    function transferFrom(address from, address to, uint256 value) public override returns (bool) {
        if (failing) return false;
        return super.transferFrom(from, to, value);
    }
}

/// @dev USDT style: `transfer` and `transferFrom` return nothing.
contract NoReturnToken {
    mapping(address account => uint256) public balanceOf;
    mapping(address owner => mapping(address spender => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 value) external {
        allowance[msg.sender][spender] = value;
    }

    function transfer(address to, uint256 value) external {
        balanceOf[msg.sender] -= value;
        balanceOf[to] += value;
    }

    function transferFrom(address from, address to, uint256 value) external {
        allowance[from][msg.sender] -= value;
        balanceOf[from] -= value;
        balanceOf[to] += value;
    }
}

/// @dev Can be frozen: while frozen, every transfer reverts (a token that blocks withdrawals).
contract FreezableToken is ERC20("Freezable", "FRZ") {
    bool public frozen;

    error Frozen();

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function setFrozen(bool frozen_) external {
        frozen = frozen_;
    }

    function _update(address from, address to, uint256 value) internal override {
        if (frozen) revert Frozen();
        super._update(from, to, value);
    }
}

/// @dev Calls back into `LpVotes` from inside its own transfers, and is itself the staker, so the nested call
///      is made by an account that really has a stake. `arm` chooses the nested call; with `swallow` the token
///      hides the failure of the nested call from `LpVotes` instead of letting it bubble up.
contract ReentrantToken is ERC20("Reentrant", "REENT") {
    ILpVotes public immutable LP_VOTES;

    bytes public payload;
    bool public swallow;
    bool public nestedCallMade;
    bool public nestedCallSucceeded;
    bytes public nestedCallReturnData;

    constructor(ILpVotes lpVotes) {
        LP_VOTES = lpVotes;
        _mint(address(this), 1_000e18);
        _approve(address(this), address(lpVotes), type(uint256).max);
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function arm(bytes calldata payload_, bool swallow_) external {
        payload = payload_;
        swallow = swallow_;
        nestedCallMade = false;
    }

    function stakeOwn(uint256 amount) external {
        LP_VOTES.stake(address(this), amount);
    }

    function unstakeOwn(uint256 amount) external {
        LP_VOTES.unstake(address(this), amount);
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        if (payload.length == 0 || nestedCallMade) return;
        nestedCallMade = true;
        (nestedCallSucceeded, nestedCallReturnData) = address(LP_VOTES).call(payload);
        if (!nestedCallSucceeded && !swallow) {
            bytes memory returnData = nestedCallReturnData;
            assembly ("memory-safe") {
                revert(add(returnData, 32), mload(returnData))
            }
        }
    }
}
