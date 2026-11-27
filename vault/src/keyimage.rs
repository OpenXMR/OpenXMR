// SPDX-License-Identifier: GPL-3.0-or-later
//! Key images of the vault's outputs.
//!
//! The key image of an output with one-time key K = (s + o)·G is I = (s + o)·Hp(K), where s is the
//! vault's spend key and o the output's key offset (known from the view key). Nobody holds s. Every
//! signer i publishes its share x_i·Hp(K) of the output, with a discrete-log-equality proof that it uses
//! the same x_i as its public verification share x_i·G from the key ceremony. With the shares of
//! `threshold` signers (its own included) a signer interpolates s·Hp(K) and adds o·Hp(K).
//!
//! A share is accepted only with a valid proof, so a signer cannot be given a wrong key image and with
//! it a wrong picture of what is spent. The proof is `dleq::DLEqProof` (Cypher Stack audit of March
//! 2023); this file only chooses the transcript.
//!
//! With one signer the single share is the whole key and the key image is computed at once.

// The arithmetic in this file is on curve points and scalars of a prime field: it cannot overflow.
#![allow(clippy::arithmetic_side_effects)]

use curve25519_dalek::{
  constants::ED25519_BASEPOINT_POINT, edwards::CompressedEdwardsY, EdwardsPoint, Scalar as DScalar,
};
use dalek_ff_group as dfg;
use dleq::DLEqProof;
use monero_wallet::{ed25519::Point, WalletOutput};
use rand_core::OsRng;
use serde::{Deserialize, Serialize};
use transcript::{RecommendedTranscript, Transcript as _};

use crate::{
  error::{bad, internal, refused, Result},
  keys::{participant, Keys},
  store::OutputRec,
  vault::Vault,
};

/// At most this many outputs per export: bounds the work a peer can ask for.
pub const MAX_SHARES: usize = 5000;

#[derive(Serialize, Deserialize)]
pub struct ShareEntry {
  pub pubkey: String,
  pub share: String,
  pub proof: String,
}

#[derive(Serialize, Deserialize)]
pub struct ShareBlob {
  pub v: u32,
  pub index: u16,
  pub shares: Vec<ShareEntry>,
}

fn transcript(pubkey: &[u8; 32], index: u16) -> RecommendedTranscript {
  let mut t = RecommendedTranscript::new(b"OXMR vault key image share v1");
  t.append_message(b"output", pubkey);
  t.append_message(b"participant", index.to_le_bytes());
  t
}

fn decode32(text: &str, what: &str) -> Result<[u8; 32]> {
  let bytes = hex::decode(text).map_err(|_| bad(format!("{what} is not hex")))?;
  <[u8; 32]>::try_from(bytes.as_slice()).map_err(|_| bad(format!("{what} is not 32 bytes")))
}

pub fn wallet_output(o: &OutputRec) -> Result<WalletOutput> {
  let bytes = hex::decode(&o.wallet_output).map_err(|_| internal("stored output record is not hex"))?;
  WalletOutput::read(&mut bytes.as_slice()).map_err(|_| internal("stored output record cannot be read"))
}

/// Hp(K): the generator a key image of output key K is made on.
fn generator(pubkey: &[u8; 32]) -> EdwardsPoint {
  Point::biased_hash(*pubkey).into()
}

fn point(bytes: &[u8; 32]) -> Option<EdwardsPoint> {
  let p = CompressedEdwardsY(*bytes).decompress()?;
  // Canonical encoding and prime order: a share with a torsion component would give a wrong image.
  (p.compress().to_bytes() == *bytes && p.is_torsion_free()).then_some(p)
}

/// This signer's share of the key image of `o`, with its proof.
pub fn own_share(keys: &Keys, o: &OutputRec) -> Result<ShareEntry> {
  let pubkey = decode32(&o.pubkey, "output key")?;
  let h = generator(&pubkey);
  let secret = keys.threshold_keys.original_secret_share();
  let share = h * **secret;
  let proof = DLEqProof::<dfg::EdwardsPoint>::prove(
    &mut OsRng,
    &mut transcript(&pubkey, keys.index),
    &[dfg::EdwardsPoint(ED25519_BASEPOINT_POINT), dfg::EdwardsPoint(h)],
    secret,
  );
  Ok(ShareEntry {
    pubkey: o.pubkey.clone(),
    share: hex::encode(share.compress().to_bytes()),
    proof: hex::encode(proof.serialize()),
  })
}

/// Checks a share of participant `from` for output key `pubkey`. Returns the share on success.
pub fn verify_share(keys: &Keys, from: u16, entry: &ShareEntry) -> Result<[u8; 32]> {
  let fail = || {
    refused(
      "keyimage-proof",
      format!("a key-image share of participant {from} does not verify"),
    )
  };
  let pubkey = decode32(&entry.pubkey, "output key")?;
  let share_bytes = decode32(&entry.share, "key-image share")?;
  let share = point(&share_bytes).ok_or_else(fail)?;
  let proof_bytes = hex::decode(&entry.proof).map_err(|_| bad("proof is not hex"))?;
  let mut reader = proof_bytes.as_slice();
  let proof = DLEqProof::<dfg::EdwardsPoint>::read(&mut reader).map_err(|_| fail())?;
  if !reader.is_empty() {
    return Err(fail());
  }
  let verification = keys.threshold_keys.original_verification_share(participant(from)?);
  proof
    .verify(
      &mut transcript(&pubkey, from),
      &[
        dfg::EdwardsPoint(ED25519_BASEPOINT_POINT),
        dfg::EdwardsPoint(generator(&pubkey)),
      ],
      &[verification, dfg::EdwardsPoint(share)],
    )
    .map_err(|_| fail())?;
  Ok(share_bytes)
}

/// The key image of `o` when this signer's own share plus the verified shares on record reach the
/// threshold; `None` otherwise.
pub fn combine(keys: &Keys, o: &OutputRec) -> Result<Option<[u8; 32]>> {
  let needed = usize::from(keys.threshold).saturating_sub(1);
  let others: Vec<(u16, &String)> = o
    .ki_shares
    .iter()
    .filter(|(i, _)| **i != keys.index)
    .take(needed)
    .map(|(i, s)| (*i, s))
    .collect();
  if others.len() < needed {
    return Ok(None);
  }
  let pubkey = decode32(&o.pubkey, "output key")?;
  let h = generator(&pubkey);
  let mut included = vec![keys.participant()?];
  for (i, _) in &others {
    included.push(participant(*i)?);
  }
  let view = keys
    .threshold_keys
    .view(included)
    .map_err(|e| internal(format!("cannot interpolate the key image: {e}")))?;
  let factor = |index: u16| -> Result<DScalar> {
    view
      .interpolation_factor(participant(index)?)
      .ok_or_else(|| internal("missing interpolation factor"))
  };

  let mut image = h * (**keys.threshold_keys.original_secret_share() * factor(keys.index)?);
  for (i, text) in others {
    let share =
      point(&decode32(text, "stored key-image share")?).ok_or_else(|| internal("stored key-image share is invalid"))?;
    image += share * factor(i)?;
  }
  let output = wallet_output(o)?;
  let offset: DScalar = output.key_offset().into();
  image += h * offset;
  Ok(Some(image.compress().to_bytes()))
}

impl Vault {
  /// This signer's key-image shares for the vault's outputs, newest first, as one opaque string for the
  /// signer process to carry to its peers.
  ///
  /// Spent outputs are included: a signer that was away while an output was spent needs its key image
  /// to learn that it is spent. Only the newest `MAX_SHARES` outputs are covered.
  pub fn export_key_image_shares(&self) -> Result<String> {
    let keys = self.keys()?;
    let mut shares = Vec::new();
    for o in self
      .state()?
      .outputs
      .iter()
      .rev()
      .filter(|o| !o.duplicate)
      .take(MAX_SHARES)
    {
      shares.push(own_share(keys, o)?);
    }
    let blob = ShareBlob {
      v: 1,
      index: keys.index,
      shares,
    };
    Ok(hex::encode(
      serde_json::to_vec(&blob).map_err(|_| internal("cannot encode shares"))?,
    ))
  }

  /// Verifies and stores the shares of other signers. `from` is the participant index the signer process
  /// authenticated the sender as; a blob that names another index is refused. Returns how many key
  /// images became known.
  pub fn import_key_image_shares(&mut self, from: u16, blob_hex: &str) -> Result<usize> {
    let bytes = hex::decode(blob_hex).map_err(|_| bad("shares are not hex"))?;
    let blob: ShareBlob = serde_json::from_slice(&bytes).map_err(|_| bad("shares are malformed"))?;
    if blob.v != 1 {
      return Err(bad("unknown share format"));
    }
    if blob.shares.len() > MAX_SHARES {
      return Err(bad("too many shares"));
    }
    let keys = self.keys()?;
    if blob.index != from || from == keys.index || from == 0 || from > keys.total {
      return Err(refused(
        "keyimage-sender",
        "the shares do not come from the participant they claim",
      ));
    }
    let mut accepted: Vec<(String, [u8; 32])> = Vec::new();
    {
      let state = self.state()?;
      for entry in &blob.shares {
        // Shares for outputs this signer does not know are ignored: it cannot check what they are for.
        let Some(o) = state.outputs.iter().find(|o| o.pubkey == entry.pubkey && !o.duplicate) else {
          continue;
        };
        if o.ki_shares.contains_key(&from) {
          continue;
        }
        accepted.push((entry.pubkey.clone(), verify_share(keys, from, entry)?));
      }
    }
    let state = self.state_mut()?;
    for (pubkey, share) in accepted {
      for o in state.outputs.iter_mut().filter(|o| o.pubkey == pubkey && !o.duplicate) {
        o.ki_shares.insert(from, hex::encode(share));
      }
    }
    let done = self.complete_key_images()?;
    self.save()?;
    Ok(done)
  }
}

#[cfg(test)]
#[allow(
  clippy::panic,
  clippy::unwrap_used,
  clippy::indexing_slicing,
  clippy::arithmetic_side_effects
)]
pub mod tests {
  use super::*;
  use crate::keys::tests_support::run_ceremony;
  use monero_wallet::{address::Network, ed25519::Scalar};

  /// An output record owned by `keys` with a chosen key offset (as a scan would produce it).
  pub fn fake_output(keys: &Keys, offset_seed: u8) -> OutputRec {
    let offset = DScalar::from(u64::from(offset_seed) + 1000);
    let spend = CompressedEdwardsY(keys.spend_pub).decompress().unwrap();
    let key = spend + ED25519_BASEPOINT_POINT * offset;
    // The serialisation of `WalletOutput`: transaction, index, global index, key, key offset, commitment
    // (mask, amount), then metadata (timelock, subaddress, payment id, arbitrary data).
    let mut bytes = Vec::new();
    bytes.extend([offset_seed; 32]);
    bytes.extend(0u64.to_le_bytes());
    bytes.extend(u64::from(offset_seed).to_le_bytes());
    bytes.extend(key.compress().to_bytes());
    bytes.extend(<[u8; 32]>::from(Scalar::from(offset)));
    bytes.extend(<[u8; 32]>::from(Scalar::from(DScalar::ONE)));
    bytes.extend(1_000_000u64.to_le_bytes());
    let template = monero_wallet::transaction::Timelock::None.serialize();
    bytes.extend(template);
    bytes.extend([0u8, 0u8]); // no subaddress, no payment id
    bytes.push(0); // no arbitrary data
    let parsed = WalletOutput::read(&mut bytes.as_slice()).unwrap();
    OutputRec {
      pubkey: hex::encode(key.compress().to_bytes()),
      txid: hex::encode([offset_seed; 32]),
      index_in_tx: 0,
      global_index: u64::from(offset_seed),
      amount: 1_000_000,
      height: 10,
      block_hash: "00".repeat(32),
      minor: 0,
      unlock_time: 0,
      coinbase: false,
      duplicate: false,
      wallet_output: hex::encode(parsed.serialize()),
      key_image: None,
      ki_shares: Default::default(),
      spend: None,
    }
  }

  #[test]
  fn single_signer_key_image_is_the_wallet_key_image() {
    let keys = crate::keys::generate_single(Network::Mainnet).unwrap();
    let o = fake_output(&keys, 1);
    let image = combine(&keys, &o).unwrap().unwrap();
    let x = **keys.threshold_keys.original_secret_share() + DScalar::from(1001u64);
    let pubkey = decode32(&o.pubkey, "k").unwrap();
    assert_eq!(
      ED25519_BASEPOINT_POINT * x,
      CompressedEdwardsY(pubkey).decompress().unwrap()
    );
    assert_eq!(image, (generator(&pubkey) * x).compress().to_bytes());
  }

  #[test]
  fn two_of_three_shares_give_every_pair_the_same_key_image() {
    let keys = run_ceremony(2, 3);
    let base = fake_output(&keys[0], 2);
    assert_eq!(combine(&keys[0], &base).unwrap(), None, "one share is not enough");
    let mut images = Vec::new();
    for (a, b) in [(0usize, 1usize), (0, 2), (1, 2), (1, 0), (2, 0)] {
      let mut o = base.clone();
      let entry = own_share(&keys[b], &o).unwrap();
      let share = verify_share(&keys[a], keys[b].index, &entry).unwrap();
      o.ki_shares.insert(keys[b].index, hex::encode(share));
      images.push(combine(&keys[a], &o).unwrap().unwrap());
    }
    assert!(images.iter().all(|i| *i == images[0]));
  }

  #[test]
  fn a_share_with_a_wrong_proof_sender_or_output_is_refused() {
    let keys = run_ceremony(2, 3);
    let o = fake_output(&keys[0], 3);
    let good = own_share(&keys[1], &o).unwrap();
    assert!(verify_share(&keys[0], 2, &good).is_ok());
    // claimed to come from participant 3
    assert!(verify_share(&keys[0], 3, &good).is_err());
    // a share for another output presented for this one
    let other = fake_output(&keys[0], 4);
    let mut swapped = own_share(&keys[1], &other).unwrap();
    swapped.pubkey = o.pubkey.clone();
    assert!(verify_share(&keys[0], 2, &swapped).is_err());
    // a different point with the proof of the good one
    let mut forged = own_share(&keys[1], &o).unwrap();
    forged.share = hex::encode((ED25519_BASEPOINT_POINT * DScalar::from(5u64)).compress().to_bytes());
    assert!(verify_share(&keys[0], 2, &forged).is_err());
    // trailing bytes after the proof
    let mut long = own_share(&keys[1], &o).unwrap();
    long.proof.push_str("00");
    assert!(verify_share(&keys[0], 2, &long).is_err());
    // a point with a torsion component
    let mut torsion = own_share(&keys[1], &o).unwrap();
    let t = CompressedEdwardsY(decode32(&torsion.share, "s").unwrap())
      .decompress()
      .unwrap()
      + curve25519_dalek::constants::EIGHT_TORSION[1];
    torsion.share = hex::encode(t.compress().to_bytes());
    assert!(verify_share(&keys[0], 2, &torsion).is_err());
  }
}
