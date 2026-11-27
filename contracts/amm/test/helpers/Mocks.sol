// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

// Test-only tokens and callees. Never deployed.

/// Plain ERC20 with configurable decimals and open mint.
contract TestToken is ERC20 {
    uint8 private immutable _dec;

    constructor(string memory n, string memory s, uint8 d) ERC20(n, s) {
        _dec = d;
    }

    function decimals() public view override returns (uint8) {
        return _dec;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// Burns 1% of every transfer between accounts (the receiver gets 99%).
contract FeeToken is ERC20 {
    constructor() ERC20("Fee Token", "FEE") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from == address(0) || to == address(0)) {
            super._update(from, to, value);
            return;
        }
        uint256 fee = value / 100;
        super._update(from, to, value - fee);
        super._update(from, address(0), fee);
    }
}

/// Token that, while the watched account is sending tokens, calls `target` once with `data`
/// and records the result. Used to attempt re-entry into a pair from a transfer hook.
contract HookToken is ERC20 {
    address public watched;
    address public target;
    bytes public data;
    bool public armed;
    bool public hookOk;
    bytes public hookRet;

    constructor() ERC20("Hook Token", "HOOK") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function arm(address watched_, address target_, bytes calldata data_) external {
        watched = watched_;
        target = target_;
        data = data_;
        armed = true;
        hookOk = true;
        delete hookRet;
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        if (armed && from == watched && from != address(0)) {
            armed = false;
            (hookOk, hookRet) = target.call(data);
        }
    }
}

/// Flash-swap callee that attempts a re-entrant call from `uniswapV2Call`.
contract ReentrantCallee {
    bool public ok = true;
    bytes public ret;
    address public pair;
    bytes public inner;

    function setInner(address pair_, bytes calldata inner_) external {
        pair = pair_;
        inner = inner_;
    }

    function uniswapV2Call(address, uint256, uint256, bytes calldata) external {
        (ok, ret) = pair.call(inner);
    }
}

/// Flash-swap callee that repays the pair with a configured payment.
contract RepayCallee {
    address public token;
    uint256 public amount;

    function set(address token_, uint256 amount_) external {
        token = token_;
        amount = amount_;
    }

    function uniswapV2Call(address, uint256, uint256, bytes calldata) external {
        ERC20(token).transfer(msg.sender, amount);
    }
}

/// Elastic-supply token: balances are shares times an index (a rebase moves every holder's balance).
contract RebaseToken {
    string public constant name = "Rebase";
    string public constant symbol = "REB";
    uint8 public constant decimals = 18;
    uint256 public index = 1e18;
    uint256 public totalShares;
    mapping(address => uint256) public shares;
    mapping(address => mapping(address => uint256)) public allowance;

    function totalSupply() public view returns (uint256) {
        return totalShares * index / 1e18;
    }

    function balanceOf(address a) public view returns (uint256) {
        return shares[a] * index / 1e18;
    }

    function mint(address to, uint256 amount) external {
        uint256 s = amount * 1e18 / index;
        shares[to] += s;
        totalShares += s;
    }

    function setIndex(uint256 i) external {
        index = i;
    }

    function approve(address s, uint256 v) external returns (bool) {
        allowance[msg.sender][s] = v;
        return true;
    }

    function transfer(address to, uint256 v) external returns (bool) {
        _move(msg.sender, to, v);
        return true;
    }

    function transferFrom(address from, address to, uint256 v) external returns (bool) {
        uint256 a = allowance[from][msg.sender];
        if (a != type(uint256).max) allowance[from][msg.sender] = a - v;
        _move(from, to, v);
        return true;
    }

    function _move(address from, address to, uint256 v) internal {
        uint256 s = v * 1e18 / index;
        shares[from] -= s;
        shares[to] += s;
    }
}

/// Stablecoin whose issuer can block accounts: transfers from or to a blocked account revert.
contract BlockableStable is ERC20 {
    mapping(address => bool) public blocked;

    constructor() ERC20("Blockable Stable", "BSTB") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function setBlocked(address a, bool b) external {
        blocked[a] = b;
    }

    function _update(address from, address to, uint256 value) internal override {
        require(!blocked[from] && !blocked[to], "BLOCKED");
        super._update(from, to, value);
    }
}
