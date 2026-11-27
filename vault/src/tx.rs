// SPDX-License-Identifier: GPL-3.0-or-later
//! Payout proposals.
//!
//! A proposal is NOT a transaction blob. It is the short list of facts a payout is made of:
//! which vault outputs are spent (with the ring chosen for each), who is paid how much, the fee rate and
//! a seed for the transaction's randomness. Every signer, the proposer included, builds the transaction
//! from these facts with its own copy of the vault's outputs (`rebuild`). So a signer always knows what
//! it signs: the recipients and amounts are the ones in the list, the change goes to the vault because
//! this code puts it there, and the fee is the one `monero-wallet` computes for the transaction.
//!
//! `monero-wallet` derives everything else deterministically from the same facts (output keys, the
//! transaction key, the order of outputs), so all signers arrive at the same transaction, and the
//! signing machine of `sign.rs` is created from exactly this rebuilt object.
//!
//! The proposal id is a hash over the rebuilt transaction description as `monero-wallet` serialises it.

use std::collections::{HashMap, HashSet};

use monero_wallet::{
  address::{AddressType, MoneroAddress},
  interface::prelude::*,
  ringct::RctType,
  send::{Change, Eventuality, SignableTransaction},
  transaction::Input,
  OutputWithDecoys,
};
use rand_core::{OsRng, RngCore as _};
use serde::{Deserialize, Serialize};
use sha2::{Digest as _, Sha256};
use subtle::ConstantTimeEq as _;
use zeroize::Zeroizing;

use crate::{
  error::{bad, internal, node, not_ready, refused, Result},
  keyimage::wallet_output,
  store::OutputRec,
  vault::{is_unlocked, to_usize, Spent, Vault},
};

pub const RING_SIZE: u8 = 16;
/// Monero allows 16 outputs; one is the change.
pub const MAX_PAYMENTS: usize = 15;
pub const MAX_INPUTS: usize = 24;
/// How often the decoy selection of one input is run before a proposal fails.
const DECOY_ATTEMPTS: u32 = 40;
/// Above this fee rate (piconero per byte) the node's estimate is not believed.
const MAX_FEE_PER_WEIGHT: u64 = 50_000_000;
/// Byte range of the spendable data inside a serialised `WalletOutput`
/// (transaction 32, index 8, global index 8 | key 32, key offset 32, mask 32, amount 8 | metadata).
const OUTPUT_DATA: std::ops::Range<usize> = 48..152;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ProposalInput {
  /// One-time key of the vault output to spend.
  pub pubkey: String,
  /// The ring: hex of `Decoys::serialize()` (offsets, position of the real output, ring members).
  pub decoys: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ProposalPayment {
  pub address: String,
  /// Piconero, decimal.
  pub amount: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Proposal {
  pub v: u32,
  /// Seed of the transaction's randomness (transaction key, output order). 32 bytes hex.
  pub seed: String,
  pub fee_per_weight: String,
  pub fee_mask: String,
  pub inputs: Vec<ProposalInput>,
  pub payments: Vec<ProposalPayment>,
}

impl Proposal {
  pub fn encode(&self) -> Result<String> {
    Ok(hex::encode(
      serde_json::to_vec(self).map_err(|_| internal("cannot encode the proposal"))?,
    ))
  }

  pub fn decode(text: &str) -> Result<Proposal> {
    if text.len() > 2_000_000 {
      return Err(bad("the proposal is too large"));
    }
    let bytes = hex::decode(text).map_err(|_| bad("the proposal is not hex"))?;
    serde_json::from_slice(&bytes).map_err(|_| bad("the proposal is malformed"))
  }
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct Recipient {
  pub address: String,
  pub amount: String,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Source {
  pub pubkey: String,
  pub amount: String,
  pub key_image: String,
}

/// What a signer needs to know about the transaction it is asked to sign. Every field is computed by
/// this daemon from its own rebuild; nothing is copied from the proposer's claims.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Description {
  pub proposal_id: String,
  pub amount_in: String,
  pub amount_out: String,
  pub fee: String,
  pub change_amount: String,
  pub change_address: String,
  pub ring_size: u8,
  pub unlock_time: String,
  pub extra: String,
  pub recipients: Vec<Recipient>,
  pub sources: Vec<Source>,
}

/// Why a proposal is rebuilt: to sign it now, or to check afterwards what a transaction paid.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Mode {
  /// Every input must be spendable now and not reserved for a different proposal.
  Sign,
  /// Inputs only have to be outputs of this vault.
  Verify,
}

pub struct Built {
  pub signable: SignableTransaction,
  pub description: Description,
  /// Output keys of the inputs.
  pub inputs: Vec<String>,
  /// Key images of the inputs, where known.
  pub key_images: Vec<Option<String>>,
}

/// What the builder needs to know about the chain right now.
pub struct ChainView<'a> {
  pub node_height: u64,
  pub status: &'a HashMap<String, Spent>,
}

fn amount(text: &str, what: &str) -> Result<u64> {
  if text.is_empty() || text.len() > 20 || !text.bytes().all(|b| b.is_ascii_digit()) {
    return Err(bad(format!("{what} is not a decimal amount")));
  }
  text
    .parse::<u64>()
    .map_err(|_| bad(format!("{what} does not fit an amount")))
}

fn sum(values: impl Iterator<Item = u64>) -> Result<u64> {
  let mut total = 0u64;
  for v in values {
    total = total
      .checked_add(v)
      .ok_or_else(|| refused("amounts", "amounts overflow"))?;
  }
  Ok(total)
}

/// The fee shares of `n` payers: floor(fee / n) each, the first (fee mod n) one piconero more. The same
/// rule as the signer's `feeShares`.
pub fn fee_shares(fee: u64, n: usize) -> Result<Vec<u64>> {
  let count = u64::try_from(n).map_err(|_| internal("payer count"))?;
  let base = fee.checked_div(count).ok_or_else(|| bad("no fee payer"))?;
  let rest = fee.checked_rem(count).ok_or_else(|| bad("no fee payer"))?;
  let mut out = Vec::with_capacity(n);
  for i in 0..count {
    out.push(if i < rest {
      base.checked_add(1).ok_or_else(|| internal("fee share"))?
    } else {
      base
    });
  }
  Ok(out)
}

impl Vault {
  fn parse_address(&self, text: &str) -> Result<MoneroAddress> {
    let address = MoneroAddress::from_str(self.cfg.network, text).map_err(|_| {
      refused(
        "bad-address",
        "a recipient is not a valid address of the configured network",
      )
    })?;
    match address.kind() {
      AddressType::Legacy | AddressType::LegacyIntegrated(_) | AddressType::Subaddress => Ok(address),
      // Featured addresses are a monero-oxide extension no ordinary wallet can receive on.
      AddressType::Featured { .. } => Err(refused("bad-address", "featured addresses are not paid")),
    }
  }

  /// Builds the transaction a proposal describes, from this daemon's own records.
  pub fn rebuild(&self, proposal: &Proposal, mode: Mode, chain: &ChainView<'_>) -> Result<Built> {
    let keys = self.keys()?;
    let state = self.state()?;
    if proposal.v != 1 {
      return Err(bad("unknown proposal version"));
    }
    if proposal.inputs.is_empty() || proposal.inputs.len() > MAX_INPUTS {
      return Err(refused(
        "inputs",
        format!("a proposal has between 1 and {MAX_INPUTS} inputs"),
      ));
    }
    if proposal.payments.is_empty() || proposal.payments.len() > MAX_PAYMENTS {
      return Err(refused(
        "payments",
        format!("a proposal has between 1 and {MAX_PAYMENTS} payments"),
      ));
    }
    let seed_bytes = hex::decode(&proposal.seed).map_err(|_| bad("the seed is not hex"))?;
    let seed = <[u8; 32]>::try_from(seed_bytes.as_slice()).map_err(|_| bad("the seed is not 32 bytes"))?;
    let fee_rate = FeeRate::new(
      amount(&proposal.fee_per_weight, "feePerWeight")?,
      amount(&proposal.fee_mask, "feeMask")?,
    )
    .ok_or_else(|| refused("fee-rate", "the fee rate is not usable"))?;

    // --- inputs: this signer's own outputs, with the proposed rings -------------------------------
    let mut seen = HashSet::new();
    let mut inputs = Vec::with_capacity(proposal.inputs.len());
    let mut sources = Vec::with_capacity(proposal.inputs.len());
    let mut key_images = Vec::with_capacity(proposal.inputs.len());
    let mut pubkeys = Vec::with_capacity(proposal.inputs.len());
    for input in &proposal.inputs {
      if !seen.insert(input.pubkey.as_str()) {
        return Err(refused("input-twice", "an input is listed twice"));
      }
      let record: &OutputRec = state
        .outputs
        .iter()
        .find(|o| o.pubkey == input.pubkey && !o.duplicate)
        .ok_or_else(|| {
          refused(
            "unknown-input",
            format!("input {} is not an output of this vault here", input.pubkey),
          )
        })?;
      if mode == Mode::Sign {
        let Some(image) = &record.key_image else {
          return Err(refused(
            "unknown-input",
            format!("the key image of input {} is not known yet", input.pubkey),
          ));
        };
        if record.spend.is_some() || chain.status.get(&record.pubkey) != Some(&Spent::No) {
          return Err(refused(
            "spent-input",
            format!("input {} (key image {image}) is spent or being spent", input.pubkey),
          ));
        }
        if !is_unlocked(record, chain.node_height) {
          return Err(refused(
            "locked-input",
            format!("input {} is not spendable yet", input.pubkey),
          ));
        }
      }
      let output = wallet_output(record)?;
      let serialized = output.serialize();
      let data = serialized
        .get(OUTPUT_DATA)
        .ok_or_else(|| internal("stored output record is too short"))?;
      let decoys = hex::decode(&input.decoys).map_err(|_| bad("a ring is not hex"))?;
      let mut joined = Vec::with_capacity(data.len().saturating_add(decoys.len()));
      joined.extend_from_slice(data);
      joined.extend_from_slice(&decoys);
      let mut reader = joined.as_slice();
      let with_decoys = OutputWithDecoys::read(&mut reader)
        .map_err(|_| refused("ring", format!("the ring of input {} is malformed", input.pubkey)))?;
      if !reader.is_empty() {
        return Err(refused("ring", "a ring has trailing bytes"));
      }
      // The layout assumption above is checked on every use: what was read must be our own output.
      if with_decoys.key() != output.key()
        || with_decoys.key_offset() != output.key_offset()
        || !bool::from(with_decoys.commitment().ct_eq(output.commitment()))
      {
        return Err(internal("the stored output record does not have the expected layout"));
      }
      let ring = with_decoys.decoys();
      let members = ring.signer_ring_members();
      let real_position = ring.positions().get(usize::from(ring.signer_index())).copied();
      if ring.len() != usize::from(RING_SIZE)
        || members.first() != Some(&output.key())
        || members.get(1) != Some(&output.commitment().commit())
        || real_position != Some(output.index_on_blockchain())
      {
        return Err(refused(
          "ring",
          format!(
            "the ring of input {} does not contain that output at the stated place",
            input.pubkey
          ),
        ));
      }
      sources.push(Source {
        pubkey: record.pubkey.clone(),
        amount: record.amount.to_string(),
        key_image: record.key_image.clone().unwrap_or_default(),
      });
      key_images.push(record.key_image.clone());
      pubkeys.push(record.pubkey.clone());
      inputs.push(with_decoys);
    }
    let amount_in = sum(sources.iter().filter_map(|s| s.amount.parse::<u64>().ok()))?;

    // --- payments --------------------------------------------------------------------------------
    let mut payments = Vec::with_capacity(proposal.payments.len());
    let mut recipients = Vec::with_capacity(proposal.payments.len());
    for payment in &proposal.payments {
      let address = self.parse_address(&payment.address)?;
      let value = amount(&payment.amount, "payment amount")?;
      if value == 0 {
        return Err(refused("amounts", "a payment of zero"));
      }
      // The address is echoed as monero-wallet encodes it, so the caller compares what is really paid.
      recipients.push(Recipient {
        address: address.to_string(),
        amount: value.to_string(),
      });
      payments.push((address, value));
    }
    let paid = sum(payments.iter().map(|(_, a)| *a))?;

    // --- the transaction ---------------------------------------------------------------------------
    let signable = SignableTransaction::new(
      RctType::ClsagBulletproofPlus,
      Zeroizing::new(seed),
      inputs,
      payments,
      // Change always returns to the vault's primary address.
      Change::new(keys.view_pair.clone(), None),
      vec![],
      fee_rate,
    )
    .map_err(|e| refused("build", format!("the transaction cannot be built: {e}")))?;
    let fee = signable.necessary_fee();
    let change = amount_in
      .checked_sub(paid)
      .and_then(|rest| rest.checked_sub(fee))
      .ok_or_else(|| refused("build", "inputs do not cover payments and fee"))?;
    let amount_out = amount_in.checked_sub(fee).ok_or_else(|| internal("fee above inputs"))?;

    let mut hash = Sha256::new();
    hash.update(b"OXMR vault proposal v1");
    hash.update(signable.serialize());
    let proposal_id = hex::encode(hash.finalize());

    if mode == Mode::Sign {
      let reserved = self.reserved()?;
      for pubkey in &pubkeys {
        if let Some(other) = reserved.get(pubkey) {
          if *other != proposal_id {
            return Err(refused(
              "reserved-input",
              format!("input {pubkey} is reserved for proposal {other}, which this signer gave a signature share for"),
            ));
          }
        }
      }
    }

    let description = Description {
      proposal_id,
      amount_in: amount_in.to_string(),
      amount_out: amount_out.to_string(),
      fee: fee.to_string(),
      change_amount: change.to_string(),
      change_address: keys.address.clone(),
      ring_size: RING_SIZE,
      unlock_time: "0".to_owned(),
      extra: hex::encode(Eventuality::from(signable.clone()).extra()),
      recipients,
      sources,
    };
    Ok(Built {
      signable,
      description,
      inputs: pubkeys,
      key_images,
    })
  }

  /// Chooses inputs: the smallest single output that covers `total`, else the largest outputs first.
  fn select_inputs(&self, total: u64, chain: &ChainView<'_>) -> Result<Vec<OutputRec>> {
    let reserved = self.reserved()?;
    let mut spendable: Vec<&OutputRec> = self
      .state()?
      .outputs
      .iter()
      .filter(|o| {
        !o.duplicate
          && o.key_image.is_some()
          && o.spend.is_none()
          && chain.status.get(&o.pubkey) == Some(&Spent::No)
          && is_unlocked(o, chain.node_height)
          && !reserved.contains_key(&o.pubkey)
      })
      .collect();
    spendable.sort_by_key(|o| (o.amount, o.height, o.global_index));
    if let Some(single) = spendable.iter().find(|o| o.amount >= total) {
      return Ok(vec![(*single).clone()]);
    }
    let mut chosen = Vec::new();
    let mut have = 0u64;
    for o in spendable.iter().rev() {
      if chosen.len() >= MAX_INPUTS {
        break;
      }
      chosen.push((*o).clone());
      have = have
        .checked_add(o.amount)
        .ok_or_else(|| refused("amounts", "amounts overflow"))?;
      if have >= total {
        return Ok(chosen);
      }
    }
    Err(refused("funds", "the spendable outputs do not cover the payments"))
  }

  /// Builds a proposal that pays `destinations`. The network fee is taken from the destinations listed
  /// in `fee_payers`, split by `fee_shares`; the vault itself never pays a fee. Returns the proposal,
  /// what each destination receives, and the rebuilt transaction.
  pub async fn propose(
    &mut self,
    destinations: &[(String, u64)],
    fee_payers: &[usize],
    chain: &ChainView<'_>,
  ) -> Result<(Proposal, Vec<u64>, Built)> {
    if destinations.is_empty() || destinations.len() > MAX_PAYMENTS {
      return Err(refused(
        "payments",
        format!("a proposal has between 1 and {MAX_PAYMENTS} payments"),
      ));
    }
    let unique: HashSet<usize> = fee_payers.iter().copied().collect();
    if fee_payers.is_empty() || unique.len() != fee_payers.len() || fee_payers.iter().any(|i| *i >= destinations.len())
    {
      return Err(bad("feePayers must name at least one destination, each once"));
    }
    for (address, value) in destinations {
      self.parse_address(address)?;
      if *value == 0 {
        return Err(refused("amounts", "a payment of zero"));
      }
    }
    let total = sum(destinations.iter().map(|(_, a)| *a))?;
    let chosen = self.select_inputs(total, chain)?;

    let rpc = self.rpc().await?;
    let tip = to_usize(
      chain
        .node_height
        .checked_sub(1)
        .ok_or_else(|| not_ready("node", "the node has no blocks"))?,
    )?;
    let mut inputs = Vec::with_capacity(chosen.len());
    for record in &chosen {
      // monero-wallet gives up after a fixed number of draws. On a young chain, where most outputs are
      // block rewards still inside their 60-block lock, one run often does not find 15 usable decoys;
      // every run draws anew, so it is simply run again.
      let mut attempt = 0u32;
      let with_decoys = loop {
        attempt = attempt.saturating_add(1);
        match OutputWithDecoys::new(&mut OsRng, &rpc, RING_SIZE, tip, wallet_output(record)?).await {
          Ok(found) => break found,
          Err(e) if attempt < DECOY_ATTEMPTS && e.to_string().contains("round limit") => {}
          Err(e) => return Err(crate::error::Error::Node(format!("decoy selection failed: {e}"))),
        }
      };
      inputs.push(ProposalInput {
        pubkey: record.pubkey.clone(),
        decoys: hex::encode(with_decoys.decoys().serialize()),
      });
    }
    let fee_rate = rpc
      .fee_rate(self.cfg.fee_priority, MAX_FEE_PER_WEIGHT)
      .await
      .map_err(node)?;
    let mut seed = [0u8; 32];
    OsRng.fill_bytes(&mut seed);

    let make = |amounts: &[u64]| Proposal {
      v: 1,
      seed: hex::encode(seed),
      fee_per_weight: fee_rate.per_weight().to_string(),
      fee_mask: fee_mask(&fee_rate).to_string(),
      inputs: inputs.clone(),
      payments: destinations
        .iter()
        .zip(amounts)
        .map(|((address, _), value)| ProposalPayment {
          address: address.clone(),
          amount: value.to_string(),
        })
        .collect(),
    };

    // The fee depends on the shape of the transaction, not on its amounts: learn it with 1-piconero
    // payments (which the inputs always cover), then set the real amounts.
    let probe = self.rebuild(&make(&vec![1u64; destinations.len()]), Mode::Sign, chain)?;
    let fee = probe.signable.necessary_fee();
    let shares = fee_shares(fee, fee_payers.len())?;
    let mut amounts: Vec<u64> = destinations.iter().map(|(_, a)| *a).collect();
    for (payer, share) in fee_payers.iter().zip(&shares) {
      let slot = amounts.get_mut(*payer).ok_or_else(|| internal("fee payer index"))?;
      *slot = slot.checked_sub(*share).filter(|rest| *rest > 0).ok_or_else(|| {
        refused(
          "fee-exceeds-amount",
          "a payout would be zero or negative after its fee share",
        )
      })?;
    }
    let proposal = make(&amounts);
    let built = self.rebuild(&proposal, Mode::Sign, chain)?;
    if built.signable.necessary_fee() != fee {
      return Err(internal(
        "the fee changed between two builds of the same transaction shape",
      ));
    }
    Ok((proposal, amounts, built))
  }

  /// Checks that transaction `txid` is the transaction of `proposal`: same outputs to the same
  /// recipients with the same amounts, no time lock, and the key images of the proposal's inputs.
  pub async fn check_payment(
    &mut self,
    proposal: &Proposal,
    txid: &str,
    chain: &ChainView<'_>,
  ) -> Result<(bool, Description)> {
    let built = self.rebuild(proposal, Mode::Verify, chain)?;
    let hash_bytes = hex::decode(txid).map_err(|_| bad("txid is not hex"))?;
    let hash = <[u8; 32]>::try_from(hash_bytes.as_slice()).map_err(|_| bad("txid is not 32 bytes"))?;
    let rpc = self.rpc().await?;
    let tx = rpc.pruned_transaction(hash).await.map_err(node)?;
    let mut matches = Eventuality::from(built.signable.clone()).matches(&tx);
    // `matches` cannot see which outputs were spent. Where this signer knows the key images, they must
    // be the ones in the transaction.
    let in_tx: HashSet<String> = tx
      .prefix()
      .inputs
      .iter()
      .filter_map(|i| match i {
        Input::ToKey { key_image, .. } => Some(hex::encode(key_image.to_bytes())),
        Input::Gen(_) => None,
      })
      .collect();
    if in_tx.len() != built.inputs.len() || built.key_images.iter().flatten().any(|k| !in_tx.contains(k)) {
      matches = false;
    }
    Ok((matches, built.description))
  }
}

/// The quantisation mask of a fee rate. `FeeRate` has no getter for it; its serialisation is
/// `per_weight` then `mask`, both little-endian u64.
pub fn fee_mask(rate: &FeeRate) -> u64 {
  let bytes = rate.serialize();
  let mut mask = [0u8; 8];
  if let Some(slice) = bytes.get(8..16) {
    mask.copy_from_slice(slice);
  }
  u64::from_le_bytes(mask)
}

#[cfg(test)]
#[allow(clippy::panic, clippy::unwrap_used, clippy::indexing_slicing)]
mod tests {
  use super::*;

  #[test]
  fn fee_shares_follow_the_signers_rule() {
    assert_eq!(fee_shares(10, 3).unwrap(), vec![4, 3, 3]);
    assert_eq!(fee_shares(9, 3).unwrap(), vec![3, 3, 3]);
    assert_eq!(fee_shares(2, 3).unwrap(), vec![1, 1, 0]);
    assert_eq!(fee_shares(7, 1).unwrap(), vec![7]);
    assert!(fee_shares(7, 0).is_err());
  }

  #[test]
  fn amounts_are_strict_decimals() {
    assert_eq!(amount("18446744073709551615", "a").unwrap(), u64::MAX);
    for bad in [
      "",
      "-1",
      "1.0",
      "0x10",
      " 1",
      "18446744073709551616",
      "1e3",
      "123456789012345678901",
    ] {
      assert!(amount(bad, "a").is_err(), "{bad:?} must be refused");
    }
    assert!(sum([u64::MAX, 1].into_iter()).is_err());
  }

  #[test]
  fn fee_mask_is_read_back_from_the_rate() {
    let rate = FeeRate::new(20_000, 10_000).unwrap();
    assert_eq!(rate.per_weight(), 20_000);
    assert_eq!(fee_mask(&rate), 10_000);
  }

  #[test]
  fn a_proposal_with_unknown_fields_or_bad_encoding_is_refused() {
    let p = Proposal {
      v: 1,
      seed: "00".repeat(32),
      fee_per_weight: "20000".to_owned(),
      fee_mask: "10000".to_owned(),
      inputs: vec![],
      payments: vec![],
    };
    let text = p.encode().unwrap();
    assert_eq!(Proposal::decode(&text).unwrap(), p);
    assert!(Proposal::decode("zz").is_err());
    let extra =
      hex::encode(br#"{"v":1,"seed":"00","feePerWeight":"1","feeMask":"1","inputs":[],"payments":[],"change":"x"}"#);
    assert!(Proposal::decode(&extra).is_err());
  }
}
