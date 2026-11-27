// SPDX-License-Identifier: GPL-3.0-or-later
//! Payout planning and the independent check every signer runs on a transaction set before signing
//! (port of `signer/src/withdrawals/plan.ts`; SPEC 5.2, tasks SG-16 to SG-18). Pure functions: no I/O.
//!
//! Rules:
//! - a batch holds at most 15 destinations in total (payouts plus self-payments); a payout to an
//!   integrated address goes alone; one payout per distinct address per batch;
//! - the network fee is paid by the payouts only, split equally: each pays floor(fee / n) and the first
//!   (fee mod n) payouts pay one piconero more. The vault never pays a fee, so its balance falls by
//!   exactly the burned amounts;
//! - the only recipients allowed are the planned Pending withdrawals with `amount - feeShare`, and the
//!   vault's own primary address for the planned self-payments; change returns to the vault.

use crate::error::{Error, Result};
use crate::store::{SetInput, SetPlan};
use crate::u256::U256;
use crate::util::{sha256_hex, to_json};
use crate::vault::backend::{TransferDescription, VaultKeys, VaultOutput};
use crate::xmr::{decode_address, to_hex, validate_address, AddressType, Network, ValidationResult};
use curve25519_dalek::edwards::CompressedEdwardsY;
use curve25519_dalek::scalar::Scalar;
use indexmap::IndexMap;
use serde_json::{json, Value};

pub const MAX_DESTINATIONS: usize = 15;
pub const RING_SIZE: i64 = 16;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Payable {
  pub id: U256,
  pub address: String,
  pub amount: U256,
}

pub fn fee_shares(fee: u64, n: usize) -> Result<Vec<u64>> {
  let count = u64::try_from(n)
    .ok()
    .filter(|c| *c >= 1)
    .ok_or_else(|| Error::other("feeShares: bad arguments"))?;
  let base = fee
    .checked_div(count)
    .ok_or_else(|| Error::other("feeShares: bad arguments"))?;
  let rest = fee
    .checked_rem(count)
    .ok_or_else(|| Error::other("feeShares: bad arguments"))?;
  let mut out = Vec::with_capacity(n);
  let mut i: u64 = 0;
  while i < count {
    out.push(base.saturating_add(u64::from(i < rest)));
    i = i.saturating_add(1);
  }
  Ok(out)
}

/// Canonical identity of an address: two strings with the same key pay the same destination.
pub fn address_key(address: &str, payment_id_override: Option<&str>) -> Result<String> {
  let d = decode_address(address)?;
  let pid = d.payment_id.map(|p| to_hex(&p)).unwrap_or_default();
  if let Some(over) = payment_id_override {
    if !over.is_empty() && d.kind == AddressType::Standard {
      return Ok(format!(
        "{}|integrated|{}|{}|{}",
        d.network.as_str(),
        to_hex(&d.spend_pub),
        to_hex(&d.view_pub),
        over
      ));
    }
  }
  Ok(format!(
    "{}|{}|{}|{}|{}",
    d.network.as_str(),
    d.kind.as_str(),
    to_hex(&d.spend_pub),
    to_hex(&d.view_pub),
    pid
  ))
}

pub fn is_integrated(address: &str) -> Result<bool> {
  Ok(decode_address(address)?.kind == AddressType::Integrated)
}

/// True when `address` belongs to the vault wallet: its primary address (also as an integrated address)
/// or any of its subaddresses. For a subaddress (D, C) of a wallet with private view key a, C = a * D.
pub fn belongs_to_vault(address: &str, vault: &VaultKeys) -> Result<bool> {
  let d = decode_address(address)?;
  if d.kind != AddressType::Subaddress {
    let own = decode_address(&vault.address)?;
    return Ok(d.spend_pub == own.spend_pub && d.view_pub == own.view_pub);
  }
  let key_bytes = <[u8; 32]>::try_from(crate::xmr::from_hex(&vault.view_priv)?.as_slice())
    .map_err(|_| Error::other("invalid scalar"))?;
  // As the TypeScript signer (`Point.multiply`): the scalar must be in [1, group order).
  let a = Option::<Scalar>::from(Scalar::from_canonical_bytes(key_bytes))
    .filter(|s| *s != Scalar::ZERO)
    .ok_or_else(|| Error::other("invalid scalar"))?;
  let point = CompressedEdwardsY(d.spend_pub)
    .decompress()
    .ok_or_else(|| Error::other("invalid point"))?;
  Ok(std::ops::Mul::mul(point, a).compress().to_bytes() == d.view_pub)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Decision {
  Pay,
  Refund { reason: String },
}

/// What to do with a withdrawal request: pay it, or refund it because it cannot be paid. The address is
/// validated in full (network, checksum, keys). An address of the vault itself is not a destination.
pub fn decide_withdrawal(
  address: &str,
  network: Network,
  vault: &VaultKeys,
  amount: &U256,
  max_fee_per_payout: u64,
) -> Result<Decision> {
  if let ValidationResult::Refused { reason } = validate_address(address, network) {
    return Ok(Decision::Refund {
      reason: format!("invalid Monero address: {reason}"),
    });
  }
  if belongs_to_vault(address, vault)? {
    return Ok(Decision::Refund {
      reason: "the address belongs to the vault itself".to_string(),
    });
  }
  // The fee is taken from the payout and may be as large as MAX_FEE_PER_PAYOUT: a request that small could
  // end with nothing. The bound is the same on every signer, so all of them take the same decision.
  if *amount <= U256::from_u64(max_fee_per_payout) {
    return Ok(Decision::Refund {
      reason: "the amount does not exceed the largest fee share a payout may carry".to_string(),
    });
  }
  Ok(Decision::Pay)
}

/// Oldest first; an integrated address alone; one payout per address; at most `max_count`.
pub fn select_batch(candidates: &[Payable], max_count: usize) -> Result<Vec<Payable>> {
  let mut sorted: Vec<&Payable> = candidates.iter().collect();
  sorted.sort_by_key(|a| a.id);
  let Some(first) = sorted.first() else {
    return Ok(Vec::new());
  };
  if max_count < 1 {
    return Ok(Vec::new());
  }
  if is_integrated(&first.address)? {
    return Ok(vec![(*first).clone()]);
  }
  let mut out: Vec<Payable> = Vec::new();
  let mut seen: Vec<String> = Vec::new();
  for c in sorted {
    if out.len() >= max_count.min(MAX_DESTINATIONS) {
      break;
    }
    if is_integrated(&c.address)? {
      continue;
    }
    let key = address_key(&c.address, None)?;
    if seen.contains(&key) {
      continue;
    }
    seen.push(key);
    out.push(c.clone());
  }
  Ok(out)
}

pub struct SelfPaymentInput {
  pub spendable_outputs: i64,
  pub unlocked_balance: u64,
  /// Sum of the planned payouts (bridge amounts).
  pub payout_total: U256,
  pub min_outputs: i64,
  pub min_split_amount: u64,
  pub free_slots: i64,
}

/// Self-payments that split the change so that the pool of spendable outputs grows back to
/// `min_outputs`. Returns amounts (possibly none). Sized so that one input usually still suffices.
pub fn plan_self_payments(i: &SelfPaymentInput) -> Vec<u64> {
  let Some(spare) = U256::from_u64(i.unlocked_balance)
    .checked_sub(&i.payout_total)
    .and_then(|s| s.to_u64())
  else {
    return Vec::new();
  };
  if i.spendable_outputs < 1 || spare == 0 {
    return Vec::new();
  }
  let mut k = i.min_outputs.saturating_sub(i.spendable_outputs).min(i.free_slots);
  while k >= 1 {
    let divisor = k.saturating_add(1).saturating_mul(i.spendable_outputs);
    let each = u64::try_from(divisor)
      .ok()
      .and_then(|d| spare.checked_div(d))
      .unwrap_or(0);
    if each >= i.min_split_amount && each > 0 {
      return usize::try_from(k).map(|n| vec![each; n]).unwrap_or_default();
    }
    k = k.saturating_sub(1);
  }
  Vec::new()
}

pub struct VerifyInput<'a> {
  pub descriptions: &'a [TransferDescription],
  /// The planned payouts as THIS signer knows them (its own address and amount for each id).
  pub plan: &'a SetPlan,
  pub vault_address: &'a str,
  pub network: Network,
  /// This signer's own view of the vault's outputs.
  pub outputs: &'a [VaultOutput],
  pub max_fee_per_payout: u64,
  pub max_self_payments: i64,
  pub min_split_amount: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Verified {
  pub set_id: String,
  pub inputs: Vec<SetInput>,
  pub fee: u64,
  pub extra: String,
  pub shares: Vec<u64>,
  /// What leaves the vault: inputs minus change minus self-payments (the payouts and the fee).
  pub left_vault: u128,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VerifyResult {
  Ok(Verified),
  /// `severe`: the transaction does something the plan does not say. Not explainable by lag or timing.
  Bad {
    code: String,
    reason: String,
    severe: bool,
  },
}

impl VerifyResult {
  pub fn is_ok(&self) -> bool {
    matches!(self, VerifyResult::Ok(_))
  }
}

fn bad(code: &str, reason: impl Into<String>, severe: bool) -> Result<VerifyResult> {
  Ok(VerifyResult::Bad {
    code: code.to_string(),
    reason: reason.into(),
    severe,
  })
}

/// A non-negative integer of any size as decimal digits (most significant first, no leading zeros).
/// Plan amounts come from peers as decimal text of up to 78 digits; the TypeScript signer compares them
/// as `bigint`s, so the comparison here must be exact for any size as well.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Dec(Vec<u8>);

impl Dec {
  /// Decimal digits only; `None` for anything else.
  fn parse(text: &str) -> Option<Dec> {
    if text.is_empty() || !text.bytes().all(|b| b.is_ascii_digit()) {
      return None;
    }
    let digits: Vec<u8> = text
      .bytes()
      .map(|b| b.saturating_sub(b'0'))
      .skip_while(|d| *d == 0)
      .collect();
    Some(Dec(if digits.is_empty() { vec![0] } else { digits }))
  }
  fn from_u128(v: u128) -> Dec {
    Dec(v.to_string().bytes().map(|b| b.saturating_sub(b'0')).collect())
  }
  fn is_zero(&self) -> bool {
    self.0 == [0]
  }
  fn add(&self, other: &Dec) -> Dec {
    let mut out: Vec<u8> = Vec::with_capacity(self.0.len().max(other.0.len()).saturating_add(1));
    let (mut a, mut b) = (self.0.iter().rev(), other.0.iter().rev());
    let mut carry = 0u8;
    loop {
      let (x, y) = (a.next(), b.next());
      if x.is_none() && y.is_none() {
        break;
      }
      let total = x
        .copied()
        .unwrap_or(0)
        .saturating_add(y.copied().unwrap_or(0))
        .saturating_add(carry);
      out.push(total % 10);
      carry = total / 10;
    }
    if carry > 0 {
      out.push(carry);
    }
    out.reverse();
    Dec(out)
  }
  /// `self - other`; `None` when the result would be negative.
  fn checked_sub(&self, other: &Dec) -> Option<Dec> {
    if *self < *other {
      return None;
    }
    let mut out: Vec<u8> = Vec::with_capacity(self.0.len());
    let mut b = other.0.iter().rev();
    let mut borrow = 0u8;
    for x in self.0.iter().rev() {
      let y = b.next().copied().unwrap_or(0).saturating_add(borrow);
      let (digit, next) = if *x >= y {
        (x.saturating_sub(y), 0)
      } else {
        (x.saturating_add(10).saturating_sub(y), 1)
      };
      out.push(digit);
      borrow = next;
    }
    let mut digits: Vec<u8> = out.into_iter().rev().skip_while(|d| *d == 0).collect();
    if digits.is_empty() {
      digits.push(0);
    }
    Some(Dec(digits))
  }
  fn to_u128(&self) -> Option<u128> {
    self.to_string().parse().ok()
  }
}

impl Ord for Dec {
  fn cmp(&self, other: &Dec) -> std::cmp::Ordering {
    self.0.len().cmp(&other.0.len()).then_with(|| self.0.cmp(&other.0))
  }
}
impl PartialOrd for Dec {
  fn partial_cmp(&self, other: &Dec) -> Option<std::cmp::Ordering> {
    Some(self.cmp(other))
  }
}
impl std::fmt::Display for Dec {
  fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
    let text: String = self.0.iter().map(|d| char::from(b'0'.saturating_add(*d))).collect();
    write!(f, "{text}")
  }
}

/// A decimal string of the plan as an exact integer (`BigInt(text)` for the digit strings that the
/// peer handlers and the store produce); `None` for any other text.
fn plan_amount(text: &str) -> Option<Dec> {
  Dec::parse(text)
}

fn all_zero_digits(text: &str) -> bool {
  text.bytes().all(|b| b == b'0')
}

pub fn verify_transfer(i: &VerifyInput<'_>) -> Result<VerifyResult> {
  let n = i.plan.withdrawals.len();
  let mut selfs: Vec<Dec> = Vec::new();
  for s in &i.plan.self_payments {
    let Some(v) = plan_amount(s) else {
      return bad("self-payments", "self-payments are too many or too small", false);
    };
    selfs.push(v);
  }

  // --- the plan itself ---------------------------------------------------------------------------
  if n < 1 {
    return bad("empty-plan", "a payout set needs at least one withdrawal", false);
  }
  if n.saturating_add(selfs.len()) > MAX_DESTINATIONS {
    return bad("too-many", format!("more than {MAX_DESTINATIONS} destinations"), false);
  }
  let mut ids: Vec<&str> = i.plan.withdrawals.iter().map(|w| w.id.as_str()).collect();
  ids.sort_unstable();
  ids.dedup();
  if ids.len() != n {
    return bad("duplicate-id", "a withdrawal id is listed twice", false);
  }
  let min_split = Dec::from_u128(u128::from(i.min_split_amount));
  if i64::try_from(selfs.len()).unwrap_or(i64::MAX) > i.max_self_payments
    || selfs.iter().any(|a| *a < min_split || a.is_zero())
  {
    return bad("self-payments", "self-payments are too many or too small", false);
  }
  let vault_key = address_key(i.vault_address, None)?;
  let mut expected: IndexMap<String, Dec> = IndexMap::new();
  let mut integrated: Option<String> = None;
  for w in &i.plan.withdrawals {
    let kind = match validate_address(&w.address, i.network) {
      ValidationResult::Ok { kind } => kind,
      ValidationResult::Refused { reason } => {
        return bad("bad-address", format!("withdrawal {}: {reason}", w.id), false)
      }
    };
    let key = address_key(&w.address, None)?;
    if key == vault_key || expected.contains_key(&key) {
      return bad(
        "address-twice",
        format!("withdrawal {}: address is the vault or already in the batch", w.id),
        false,
      );
    }
    if kind == AddressType::Integrated {
      integrated = Some(
        decode_address(&w.address)?
          .payment_id
          .map(|p| to_hex(&p))
          .unwrap_or_default(),
      );
    }
    let Some(amount) = plan_amount(&w.amount) else {
      return bad(
        "wrong-amount",
        format!("withdrawal {}: amount out of range", w.id),
        false,
      );
    };
    expected.insert(key, amount);
  }
  if integrated.is_some() && (n != 1 || !selfs.is_empty()) {
    return bad(
      "integrated-not-alone",
      "a payout to an integrated address must be alone",
      false,
    );
  }

  // --- the transaction ---------------------------------------------------------------------------
  let d = match i.descriptions {
    [d] => d,
    _ => {
      return bad(
        "tx-count",
        format!("the set holds {} transactions, expected 1", i.descriptions.len()),
        true,
      )
    }
  };
  if d.unlock_time != 0 {
    return bad("unlock-time", "the transaction has a non-zero unlock time", true);
  }
  if d.ring_size != RING_SIZE || d.dummy_outputs != 0 {
    return bad(
      "shape",
      format!("ring size {}, dummy outputs {}", d.ring_size, d.dummy_outputs),
      true,
    );
  }
  if d.amount_in < d.amount_out || d.amount_in.checked_sub(d.amount_out) != Some(d.fee) || d.fee == 0 {
    return bad("fee-mismatch", "fee is not inputs minus outputs", true);
  }

  let shares = fee_shares(d.fee, n)?;
  if shares.iter().any(|s| *s > i.max_fee_per_payout) {
    let first = shares.first().copied().unwrap_or(0);
    return bad(
      "fee-too-high",
      format!("fee share {first} is above MAX_FEE_PER_PAYOUT {}", i.max_fee_per_payout),
      false,
    );
  }
  // `amount - share` for every payout; one that is zero or negative refuses the whole set.
  let mut consumed = false;
  for (idx, w) in i.plan.withdrawals.iter().enumerate() {
    let amount = plan_amount(&w.amount).unwrap_or(Dec::from_u128(0));
    let share = Dec::from_u128(u128::from(shares.get(idx).copied().unwrap_or(0)));
    let rest = amount.checked_sub(&share).filter(|r| !r.is_zero());
    consumed = consumed || rest.is_none();
    expected.insert(address_key(&w.address, None)?, rest.unwrap_or(Dec::from_u128(0)));
  }
  if consumed {
    return bad(
      "fee-exceeds-amount",
      "a payout would be zero or negative after the fee",
      false,
    );
  }
  let selfs_total = selfs.iter().fold(Dec::from_u128(0), |a, b| a.add(b));
  if !selfs.is_empty() {
    expected.insert(vault_key.clone(), selfs_total.clone());
  }

  let zero_pid = all_zero_digits(&d.payment_id);
  let pid_ok = match &integrated {
    None => zero_pid,
    Some(pid) => zero_pid || d.payment_id == *pid,
  };
  if !pid_ok {
    return bad("payment-id", "unexpected payment id", true);
  }
  let mut actual: IndexMap<String, u128> = IndexMap::new();
  for rec in &d.recipients {
    let over = if integrated.is_some() && !zero_pid {
      Some(d.payment_id.as_str())
    } else {
      None
    };
    let Ok(key) = address_key(&rec.address, over) else {
      return bad("bad-recipient", "a recipient address cannot be decoded", true);
    };
    let slot = actual.entry(key).or_insert(0);
    *slot = slot.saturating_add(u128::from(rec.amount));
  }
  for (key, amount) in &actual {
    let Some(want) = expected.get(key) else {
      return bad(
        "extra-recipient",
        "the transaction pays a recipient that is not in the plan",
        true,
      );
    };
    if *want != Dec::from_u128(*amount) {
      return bad(
        "wrong-amount",
        format!("a recipient gets {amount}, expected {want}"),
        true,
      );
    }
  }
  for key in expected.keys() {
    if !actual.contains_key(key) {
      return bad("missing-recipient", "a planned payout is not in the transaction", true);
    }
  }

  let change_ok = if d.change_amount > 0 {
    d.change_address == i.vault_address
  } else {
    d.change_address.is_empty() || d.change_address == i.vault_address
  };
  if !change_ok {
    return bad("change-not-to-vault", "change does not return to the vault", true);
  }
  let recipients_total = d
    .recipients
    .iter()
    .fold(0u128, |a, r| a.saturating_add(u128::from(r.amount)));
  if recipients_total.saturating_add(u128::from(d.change_amount)) != u128::from(d.amount_out) {
    return bad("sum-mismatch", "recipients plus change is not the output total", true);
  }

  // --- the inputs --------------------------------------------------------------------------------
  let mut inputs: Vec<SetInput> = Vec::new();
  let mut total_in: u128 = 0;
  for s in &d.sources {
    // As `new Map(outputs.map(o => [o.pubkey, o]))`: the last output with a key wins.
    let o = i.outputs.iter().rev().find(|o| o.pubkey == s.pubkey);
    let spendable =
      o.filter(|o| o.amount == s.amount && !o.spent && o.unlocked && !o.frozen && !o.key_image.is_empty());
    let Some(o) = spendable else {
      return bad(
        "unknown-input",
        format!(
          "input {} is not a spendable vault output in this signer's wallet",
          s.pubkey
        ),
        false,
      );
    };
    if inputs.iter().any(|x| x.pubkey == s.pubkey) {
      return bad("input-twice", "an input is listed twice", true);
    }
    inputs.push(SetInput {
      pubkey: s.pubkey.clone(),
      key_image: o.key_image.clone(),
    });
    total_in = total_in.saturating_add(u128::from(s.amount));
  }
  if inputs.is_empty() || total_in != u128::from(d.amount_in) {
    return bad("input-sum", "inputs do not add up to the input total", true);
  }

  let mut input_keys: Vec<&str> = inputs.iter().map(|x| x.pubkey.as_str()).collect();
  input_keys.sort_unstable();
  let mut recipients: Vec<(&String, String)> = actual.iter().map(|(k, a)| (k, a.to_string())).collect();
  recipients.sort_by(|a, b| a.0.cmp(b.0));
  let recipients_json: Vec<Value> = recipients.into_iter().map(|(k, a)| json!([k, a])).collect();
  let set_id = sha256_hex(
    to_json(&json!({
      "inputs": input_keys,
      "extra": d.extra,
      "fee": d.fee.to_string(),
      "change": d.change_amount.to_string(),
      "recipients": recipients_json,
    }))
    .as_bytes(),
  );
  // The self-payments passed the recipient check, so their sum is what the transaction pays the vault (it fits).
  // A negative value cannot pass the checks above; zero is refused by the ledger.
  let left_vault = u128::from(d.amount_in)
    .saturating_sub(u128::from(d.change_amount))
    .saturating_sub(selfs_total.to_u128().unwrap_or(u128::MAX));
  Ok(VerifyResult::Ok(Verified {
    set_id,
    inputs,
    fee: d.fee,
    extra: d.extra.clone(),
    shares,
    left_vault,
  }))
}

/// Hash over the ordered output list: all signers of a round must see the same outputs in the same order.
pub fn outputs_digest(outputs: &[VaultOutput]) -> String {
  let lines: Vec<String> = outputs
    .iter()
    .map(|o| {
      format!(
        "{}:{}:{}:{}:{}",
        o.pubkey, o.amount, o.txid, o.global_index, o.block_height
      )
    })
    .collect();
  sha256_hex(lines.join("\n").as_bytes())
}
