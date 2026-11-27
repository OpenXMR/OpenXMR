// SPDX-License-Identifier: GPL-3.0-or-later
pragma solidity 0.8.28;

/// @dev Behaves like the mainnet Tether token where that differs from the ERC-20 standard: `transfer`,
///      `transferFrom` and `approve` return nothing; `approve` refuses to change a non-zero allowance to
///      another non-zero value; and a transfer fee (off by default) can be switched on, which is taken
///      out of the amount the receiver gets. 6 decimals, open `mint`. Test only.
contract MockUSDT {
    // forge-lint: disable-next-line(screaming-snake-case-const)
    string public constant name = "Mock Tether USD";
    // forge-lint: disable-next-line(screaming-snake-case-const)
    string public constant symbol = "USDT";
    // forge-lint: disable-next-line(screaming-snake-case-const)
    uint8 public constant decimals = 6;

    address public immutable FEE_COLLECTOR = msg.sender;
    uint256 public totalSupply;
    uint256 public basisPointsRate;
    uint256 public maximumFee;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    function mint(address to, uint256 amount) external {
        totalSupply += amount;
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    /// @dev Stands in for the owner-only `setParams` of the real token.
    function setParams(uint256 newBasisPoints, uint256 newMaxFee) external {
        basisPointsRate = newBasisPoints;
        maximumFee = newMaxFee;
    }

    function approve(address spender, uint256 value) external {
        require(value == 0 || allowance[msg.sender][spender] == 0, "USDT: non-zero to non-zero approve");
        allowance[msg.sender][spender] = value;
        emit Approval(msg.sender, spender, value);
    }

    function transfer(address to, uint256 value) external {
        _transfer(msg.sender, to, value);
    }

    function transferFrom(address from, address to, uint256 value) external {
        uint256 allowed = allowance[from][msg.sender];
        if (allowed != type(uint256).max) allowance[from][msg.sender] = allowed - value;
        _transfer(from, to, value);
    }

    function _transfer(address from, address to, uint256 value) private {
        uint256 fee = value * basisPointsRate / 10_000;
        if (fee > maximumFee) fee = maximumFee;
        balanceOf[from] -= value;
        balanceOf[to] += value - fee;
        emit Transfer(from, to, value - fee);
        if (fee != 0) {
            balanceOf[FEE_COLLECTOR] += fee;
            emit Transfer(from, FEE_COLLECTOR, fee);
        }
    }
}
