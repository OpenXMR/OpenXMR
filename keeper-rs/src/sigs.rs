// SPDX-License-Identifier: GPL-3.0-or-later
//! The canonical signatures of every contract function and event the keeper uses, in one place.
//! `tests/golden.rs` compares each of them with the ABI of the TypeScript keeper (`keeper/src/abi`), and the call
//! data built from them with viem's `encodeFunctionData`.

// LimitOrders
pub const LO_ORDERS: &str = "orders(uint256)";
pub const LO_IS_EXECUTABLE: &str = "isExecutable(uint256)";
pub const LO_EXECUTE_AGAINST_POOL: &str = "executeAgainstPool(uint256)";
pub const EV_ORDER_PLACED: &str = "OrderPlaced(uint256,address,address,address,uint256,uint256,uint64,uint16)";

// UniswapV2Router02
pub const ROUTER_GET_AMOUNTS_OUT: &str = "getAmountsOut(uint256,address[])";

// DepositSwapper
pub const DS_PENDING: &str = "pending(uint32)";
pub const DS_INTENTS: &str = "intents(uint32)";
pub const DS_CAN_EXECUTE: &str = "canExecute(uint32,address)";
pub const DS_NOTICED_MINTED: &str = "noticedMinted(uint32)";
pub const DS_PUBLIC_EXECUTION_TIME: &str = "publicExecutionTime(uint32)";
pub const DS_NOTICE: &str = "notice(uint32)";
pub const DS_EXECUTE: &str = "execute(uint32)";

// XmrBridge
pub const BRIDGE_MINTED_BY_ROUTE: &str = "mintedByRoute(uint32)";
pub const EV_MINTED: &str = "Minted(bytes32,uint32,address,uint256,bytes32)";

// TwapOracle, OracleRouter, pair
pub const TWAP_PERIOD: &str = "period()";
pub const TWAP_PAIR: &str = "pair()";
pub const TWAP_MAX_AGE: &str = "maxAge()";
pub const TWAP_LAST_UPDATE: &str = "lastUpdate()";
pub const TWAP_PRICE: &str = "price()";
pub const TWAP_UPDATE: &str = "update()";
pub const ORACLE_ROUTER_PRIMARY: &str = "primary()";
pub const ORACLE_ROUTER_FALLBACK: &str = "fallbackOracle()";
pub const PAIR_GET_RESERVES: &str = "getReserves()";
pub const PAIR_SYNC: &str = "sync()";

// CdpEngine
pub const CDP_ORACLE: &str = "oracle()";
pub const CDP_LIQUIDATION_BONUS_BPS: &str = "liquidationBonusBps()";
pub const CDP_POSITION: &str = "position(address)";
pub const CDP_IS_LIQUIDATABLE: &str = "isLiquidatable(address)";
pub const CDP_MAX_REPAY: &str = "maxRepay(address)";
pub const CDP_LIQUIDATE: &str = "liquidate(address,uint256)";
pub const EV_BORROWED: &str = "Borrowed(address,uint256)";

// Tokens
pub const ERC20_BALANCE_OF: &str = "balanceOf(address)";
pub const ERC20_ALLOWANCE: &str = "allowance(address,address)";
pub const ERC20_APPROVE: &str = "approve(address,uint256)";

// Lending market
pub const MORPHO_LIQUIDATE: &str = "liquidate((address,address,address,address,uint256),address,uint256,uint256,bytes)";
pub const LENS_GET_MARKET: &str = "getMarket(bytes32)";
pub const LENS_GET_POSITION: &str = "getPosition(bytes32,address,address)";
pub const EV_BORROW: &str = "Borrow(bytes32,address,address,address,uint256,uint256)";
