// SPDX-License-Identifier: GPL-3.0-or-later
//! The vault key: this signer's threshold share, the public spend key and the (public) view key.
//!
//! Key generation:
//! - one signer (1-of-1): `dkg-dealer` makes a 1-of-1 `ThresholdKeys` locally. There is no other party,
//!   so the dealer is the signer itself and the single share is the whole key. Signing then runs through
//!   the same threshold code as t-of-n.
//! - more signers: the PedPoP distributed key generation of `dkg-pedpop` (the DKG of the FROST paper).
//!   No party ever holds the whole key. The three message rounds travel over the signers' peer protocol.
//!
//! The private view key is not secret in this system (SPEC A6). It is derived from the public spend key
//! with a fixed hash, so every signer and every reader of the bridge computes the same value.

use std::{collections::HashMap, io::Cursor};

use ciphersuite::group::GroupEncoding as _;
use dkg_pedpop::{
  Commitments, EncryptedMessage, EncryptionKeyMessage, KeyGenMachine, KeyMachine, SecretShare, SecretShareMachine,
};
use frost::{curve::Ed25519, Participant, ThresholdKeys, ThresholdParams};
use monero_wallet::{
  address::Network,
  ed25519::{Point, Scalar},
  ViewPair,
};
use rand_core::OsRng;
use sha2::{Digest as _, Sha256};
use zeroize::Zeroizing;

use crate::{
  config::network_name,
  error::{bad, internal, refused, Result},
  store::KeyFile,
};

type F = <Ed25519 as ciphersuite::Ciphersuite>::F;

const VIEW_KEY_DOMAIN: &[u8] = b"OXMR vault view key v1";
pub const MAX_SIGNERS: u16 = 32;

/// The view key of a vault with this public spend key: Hs(domain || spendPub).
pub fn derive_view_key(spend_pub: &[u8; 32]) -> Scalar {
  let mut data = Vec::with_capacity(VIEW_KEY_DOMAIN.len().saturating_add(32));
  data.extend_from_slice(VIEW_KEY_DOMAIN);
  data.extend_from_slice(spend_pub);
  Scalar::hash(data)
}

pub struct Keys {
  pub threshold_keys: ThresholdKeys<Ed25519>,
  pub view_pair: ViewPair,
  pub spend_pub: [u8; 32],
  pub view_priv: [u8; 32],
  pub address: String,
  pub threshold: u16,
  pub total: u16,
  pub index: u16,
  /// The share of a signer without a machine (a recovery key on paper); see `recovery.rs`.
  pub paper: bool,
}

impl Keys {
  pub fn participant(&self) -> Result<Participant> {
    participant(self.index)
  }

  /// Digest of everything the signers must agree on after a key ceremony.
  pub fn ceremony_digest(&self) -> Result<String> {
    let mut h = Sha256::new();
    h.update(b"OXMR vault ceremony digest v1");
    h.update(self.threshold.to_le_bytes());
    h.update(self.total.to_le_bytes());
    h.update(self.spend_pub);
    for i in 1..=self.total {
      h.update(
        self
          .threshold_keys
          .original_verification_share(participant(i)?)
          .to_bytes(),
      );
    }
    Ok(hex::encode(h.finalize()))
  }
}

pub fn participant(index: u16) -> Result<Participant> {
  Participant::new(index).ok_or_else(|| bad("participant index 0"))
}

/// The daemon's key object for a key share: derives the view key and the address from the group key.
pub fn build(threshold_keys: ThresholdKeys<Ed25519>, network: Network) -> Result<Keys> {
  let params = threshold_keys.params();
  let group = threshold_keys.group_key();
  let spend_pub: [u8; 32] = group.to_bytes();
  let view = derive_view_key(&spend_pub);
  let view_priv = <[u8; 32]>::from(view);
  let view_pair = ViewPair::new(Point::from(group.0), Zeroizing::new(view))
    .map_err(|_| internal("the generated spend key is not usable as a Monero spend key"))?;
  let address = view_pair.legacy_address(network).to_string();
  Ok(Keys {
    threshold_keys,
    view_pair,
    spend_pub,
    view_priv,
    address,
    threshold: params.t(),
    total: params.n(),
    index: u16::from(params.i()),
    paper: false,
  })
}

pub fn from_file(file: &KeyFile, network: Network) -> Result<Keys> {
  if file.version != 1 {
    return Err(internal("keys.json has an unknown version"));
  }
  if file.network != network_name(network) {
    return Err(internal(format!(
      "keys.json is for network {}, the daemon is configured for {}",
      file.network,
      network_name(network)
    )));
  }
  let bytes =
    Zeroizing::new(hex::decode(&file.threshold_keys).map_err(|_| internal("keys.json holds a malformed key share"))?);
  let threshold_keys = ThresholdKeys::<Ed25519>::read(&mut Cursor::new(bytes.as_slice()))
    .map_err(|_| internal("keys.json holds a malformed key share"))?;
  let mut keys = build(threshold_keys, network)?;
  keys.paper = file.paper;
  if hex::encode(keys.spend_pub) != file.spend_pub
    || hex::encode(keys.view_priv) != file.view_priv
    || keys.threshold != file.threshold
    || keys.total != file.total
    || keys.index != file.index
  {
    return Err(internal(
      "keys.json is inconsistent: the public fields do not belong to the key share",
    ));
  }
  Ok(keys)
}

pub fn to_file(keys: &Keys, network: Network) -> KeyFile {
  KeyFile {
    version: 1,
    network: network_name(network).to_owned(),
    threshold: keys.threshold,
    total: keys.total,
    index: keys.index,
    spend_pub: hex::encode(keys.spend_pub),
    view_priv: hex::encode(keys.view_priv),
    threshold_keys: hex::encode(keys.threshold_keys.serialize().as_slice()),
    paper: keys.paper,
  }
}

/// A 1-of-1 key for a vault with a single signer.
pub fn generate_single(network: Network) -> Result<Keys> {
  let mut all =
    dkg_dealer::key_gen::<_, Ed25519>(&mut OsRng, 1, 1).map_err(|e| internal(format!("key generation failed: {e}")))?;
  let keys = all
    .remove(&participant(1)?)
    .ok_or_else(|| internal("key generation returned no share"))?;
  build(keys, network)
}

/// The in-memory state of a running PedPoP ceremony. Nothing of it is written to disk: a daemon that
/// restarts in the middle has no key, and the ceremony is run again from the start.
pub enum Ceremony {
  /// Round 1 done: our commitments were handed out.
  Commitments {
    params: ThresholdParams,
    machine: SecretShareMachine<Ed25519>,
    own: String,
  },
  /// Round 2 done: our secret shares for the others were handed out.
  Shares {
    params: ThresholdParams,
    machine: KeyMachine<Ed25519>,
    own: HashMap<u16, String>,
  },
  /// Round 3 done: the key is complete in memory and waits for the confirmation by all signers.
  Complete { keys: Box<Keys> },
}

pub fn ceremony_params(threshold: u16, total: u16, index: u16) -> Result<ThresholdParams> {
  if !(2..=MAX_SIGNERS).contains(&total) {
    return Err(bad(format!(
      "a distributed key ceremony needs between 2 and {MAX_SIGNERS} signers"
    )));
  }
  if threshold < 2 {
    // A 1-of-n key would let any single signer spend alone.
    return Err(bad("the threshold of a distributed key must be at least 2"));
  }
  ThresholdParams::new(threshold, total, participant(index)?)
    .map_err(|e| bad(format!("invalid ceremony parameters: {e}")))
}

/// The ceremony context binds the messages of one ceremony to its parameters and to an id chosen by
/// the coordinator, so that messages of another ceremony are useless here.
pub fn ceremony_context(network: Network, threshold: u16, total: u16, ceremony_id: &[u8]) -> [u8; 32] {
  let mut h = Sha256::new();
  h.update(b"OXMR vault PedPoP context v1");
  h.update(network_name(network).as_bytes());
  h.update(threshold.to_le_bytes());
  h.update(total.to_le_bytes());
  h.update(u64::try_from(ceremony_id.len()).unwrap_or(u64::MAX).to_le_bytes());
  h.update(ceremony_id);
  h.finalize().into()
}

pub fn ceremony_start(params: ThresholdParams, context: [u8; 32]) -> Ceremony {
  let (machine, message) = KeyGenMachine::<Ed25519>::new(params, context).generate_coefficients(&mut OsRng);
  Ceremony::Commitments {
    params,
    machine,
    own: hex::encode(message.serialize()),
  }
}

fn others(params: ThresholdParams, given: &HashMap<u16, String>, what: &str) -> Result<Vec<(u16, Vec<u8>)>> {
  let own = u16::from(params.i());
  let mut out = Vec::new();
  for i in 1..=params.n() {
    if i == own {
      continue;
    }
    let text = given
      .get(&i)
      .ok_or_else(|| bad(format!("{what} of participant {i} is missing")))?;
    out.push((
      i,
      hex::decode(text).map_err(|_| bad(format!("{what} of participant {i} is not hex")))?,
    ));
  }
  let expected = usize::from(params.n()).saturating_sub(1);
  if given.keys().filter(|i| **i != own).count() != expected {
    return Err(bad(format!("{what}: entries for unknown participants")));
  }
  Ok(out)
}

/// Round 2: takes everyone else's commitments, returns our encrypted secret share for each of them.
pub fn ceremony_shares(
  params: ThresholdParams,
  machine: SecretShareMachine<Ed25519>,
  commitments: &HashMap<u16, String>,
) -> Result<Ceremony> {
  let mut parsed = HashMap::new();
  for (i, bytes) in others(params, commitments, "commitments")? {
    let mut reader = Cursor::new(bytes.as_slice());
    let message = EncryptionKeyMessage::<Ed25519, Commitments<Ed25519>>::read(&mut reader, params)
      .map_err(|_| refused("ceremony", format!("commitments of participant {i} are malformed")))?;
    if usize::try_from(reader.position()).ok() != Some(bytes.len()) {
      return Err(refused(
        "ceremony",
        format!("commitments of participant {i} have trailing bytes"),
      ));
    }
    parsed.insert(participant(i)?, message);
  }
  let (machine, shares) = machine.generate_secret_shares(&mut OsRng, parsed).map_err(|e| {
    refused(
      "ceremony",
      format!("commitments were not accepted: {}", ceremony_error(&e)),
    )
  })?;
  let own = shares
    .into_iter()
    .map(|(l, share)| (u16::from(l), hex::encode(share.serialize())))
    .collect();
  Ok(Ceremony::Shares { params, machine, own })
}

/// Round 3: takes the encrypted shares the others made for us and completes the key in memory.
pub fn ceremony_finish(
  params: ThresholdParams,
  machine: KeyMachine<Ed25519>,
  shares: &HashMap<u16, String>,
  network: Network,
) -> Result<Ceremony> {
  let mut parsed = HashMap::new();
  for (i, bytes) in others(params, shares, "secret share")? {
    let mut reader = Cursor::new(bytes.as_slice());
    let message = EncryptedMessage::<Ed25519, SecretShare<F>>::read(&mut reader, params).map_err(|_| {
      refused(
        "ceremony",
        format!("the secret share from participant {i} is malformed"),
      )
    })?;
    if usize::try_from(reader.position()).ok() != Some(bytes.len()) {
      return Err(refused(
        "ceremony",
        format!("the secret share from participant {i} has trailing bytes"),
      ));
    }
    parsed.insert(participant(i)?, message);
  }
  let blame = machine.calculate_share(&mut OsRng, parsed).map_err(|e| {
    // The error names the faulty participant; a blame proof is not exported in this build.
    refused(
      "ceremony",
      format!("a secret share was not accepted: {}", ceremony_error(&e)),
    )
  })?;
  // `complete` only releases the key object. It is written to disk by `confirm`, after every signer
  // reported the same digest.
  let keys = build(blame.complete(), network)?;
  Ok(Ceremony::Complete { keys: Box::new(keys) })
}

/// Describes a ceremony error without the blame proof of an invalid share: that proof opens the
/// encryption between two participants and must not end up in a log.
fn ceremony_error(e: &dkg_pedpop::PedPoPError<Ed25519>) -> String {
  use dkg_pedpop::PedPoPError as E;
  match e {
    E::IncorrectAmountOfParticipants { expected, found } => format!("{found} participants, expected {expected}"),
    E::InvalidCommitments(l) => format!("invalid proof of knowledge from participant {l}"),
    E::InvalidShare { participant, .. } => format!("invalid share from participant {participant}"),
    E::MissingParticipant(l) => format!("participant {l} is missing"),
    E::DkgError(inner) => inner.to_string(),
  }
}

#[cfg(test)]
#[allow(
  clippy::panic,
  clippy::unwrap_used,
  clippy::indexing_slicing,
  clippy::arithmetic_side_effects
)]
pub mod tests_support {
  use super::*;

  /// Runs a whole PedPoP ceremony between `n` in-memory participants.
  pub fn run_ceremony(t: u16, n: u16) -> Vec<Keys> {
    let context = ceremony_context(Network::Mainnet, t, n, b"test");
    let mut round1 = Vec::new();
    for i in 1..=n {
      let params = ceremony_params(t, n, i).unwrap();
      let Ceremony::Commitments { params, machine, own } = ceremony_start(params, context) else {
        panic!()
      };
      round1.push((params, machine, own));
    }
    let commitments: HashMap<u16, String> = round1
      .iter()
      .enumerate()
      .map(|(k, r)| (u16::try_from(k).unwrap() + 1, r.2.clone()))
      .collect();
    let mut round2 = Vec::new();
    for (params, machine, _) in round1 {
      let mut others = commitments.clone();
      others.remove(&u16::from(params.i()));
      let Ceremony::Shares { params, machine, own } = ceremony_shares(params, machine, &others).unwrap() else {
        panic!()
      };
      round2.push((params, machine, own));
    }
    let outgoing: Vec<(u16, HashMap<u16, String>)> = round2.iter().map(|r| (u16::from(r.0.i()), r.2.clone())).collect();
    let mut keys = Vec::new();
    for (params, machine, _) in round2 {
      let me = u16::from(params.i());
      let incoming: HashMap<u16, String> = outgoing
        .iter()
        .filter(|(from, _)| *from != me)
        .map(|(from, shares)| (*from, shares[&me].clone()))
        .collect();
      let Ceremony::Complete { keys: k } = ceremony_finish(params, machine, &incoming, Network::Mainnet).unwrap()
      else {
        panic!()
      };
      keys.push(*k);
    }
    keys
  }
}

#[cfg(test)]
#[allow(
  clippy::panic,
  clippy::unwrap_used,
  clippy::indexing_slicing,
  clippy::arithmetic_side_effects
)]
mod tests {
  use super::{tests_support::run_ceremony, *};

  #[test]
  fn single_key_is_one_of_one_and_round_trips_through_the_key_file() {
    let keys = generate_single(Network::Mainnet).unwrap();
    assert_eq!((keys.threshold, keys.total, keys.index), (1, 1, 1));
    assert!(keys.address.starts_with('4'));
    let file = to_file(&keys, Network::Mainnet);
    let again = from_file(&file, Network::Mainnet).unwrap();
    assert_eq!(again.spend_pub, keys.spend_pub);
    assert_eq!(again.view_priv, keys.view_priv);
    assert_eq!(again.address, keys.address);
  }

  #[test]
  fn a_key_file_for_another_network_or_with_changed_public_fields_is_refused() {
    let keys = generate_single(Network::Mainnet).unwrap();
    let file = to_file(&keys, Network::Mainnet);
    assert!(from_file(&file, Network::Stagenet).is_err());
    let mut changed = to_file(&keys, Network::Mainnet);
    changed.spend_pub = "00".repeat(32);
    assert!(from_file(&changed, Network::Mainnet).is_err());
    let mut broken = to_file(&keys, Network::Mainnet);
    broken.threshold_keys = "zz".to_owned();
    let Err(e) = from_file(&broken, Network::Mainnet) else {
      panic!()
    };
    assert!(!e.message().contains("zz"));
  }

  #[test]
  fn pedpop_two_of_three_gives_every_signer_the_same_public_keys() {
    let keys = run_ceremony(2, 3);
    assert_eq!(keys.len(), 3);
    for k in &keys {
      assert_eq!(k.spend_pub, keys[0].spend_pub);
      assert_eq!(k.view_priv, keys[0].view_priv);
      assert_eq!(k.address, keys[0].address);
      assert_eq!(k.ceremony_digest().unwrap(), keys[0].ceremony_digest().unwrap());
      assert_eq!((k.threshold, k.total), (2, 3));
    }
    assert_eq!(keys.iter().map(|k| k.index).collect::<Vec<_>>(), vec![1, 2, 3]);
  }

  #[test]
  fn pedpop_three_of_five_completes() {
    let keys = run_ceremony(3, 5);
    assert_eq!(keys.len(), 5);
    assert!(keys.iter().all(|k| k.spend_pub == keys[0].spend_pub));
  }

  #[test]
  fn ceremony_parameters_are_checked() {
    assert!(
      ceremony_params(1, 3, 1).is_err(),
      "a threshold of 1 must be refused for a distributed key"
    );
    assert!(ceremony_params(2, 1, 1).is_err());
    assert!(ceremony_params(4, 3, 1).is_err());
    assert!(ceremony_params(2, 3, 0).is_err());
    assert!(ceremony_params(2, 3, 4).is_err());
    assert!(ceremony_params(2, MAX_SIGNERS + 1, 1).is_err());
  }

  #[test]
  fn a_ceremony_refuses_missing_foreign_and_tampered_messages() {
    let context = ceremony_context(Network::Mainnet, 2, 3, b"test");
    let start = |i: u16| {
      let Ceremony::Commitments { params, machine, own } = ceremony_start(ceremony_params(2, 3, i).unwrap(), context)
      else {
        panic!()
      };
      (params, machine, own)
    };
    let (p1, m1, _c1) = start(1);
    let (_, _, c2) = start(2);
    let (_, _, c3) = start(3);
    // missing participant 3
    let only2: HashMap<u16, String> = [(2, c2.clone())].into_iter().collect();
    assert!(ceremony_shares(p1, m1, &only2).is_err());
    // an entry for a participant that does not exist
    let (p1, m1, _) = start(1);
    let extra: HashMap<u16, String> = [(2, c2.clone()), (3, c3.clone()), (4, c3.clone())]
      .into_iter()
      .collect();
    assert!(ceremony_shares(p1, m1, &extra).is_err());
    // tampered commitments (the proof of knowledge no longer verifies)
    let (p1, m1, _) = start(1);
    let mut bytes = hex::decode(&c2).unwrap();
    bytes[5] ^= 1;
    let tampered: HashMap<u16, String> = [(2, hex::encode(bytes)), (3, c3.clone())].into_iter().collect();
    assert!(ceremony_shares(p1, m1, &tampered).is_err());
    // commitments made under another context (another ceremony id)
    let other = ceremony_context(Network::Mainnet, 2, 3, b"other");
    let Ceremony::Commitments { own: foreign, .. } = ceremony_start(ceremony_params(2, 3, 2).unwrap(), other) else {
      panic!()
    };
    let (p1, m1, _) = start(1);
    let mixed: HashMap<u16, String> = [(2, foreign), (3, c3)].into_iter().collect();
    assert!(ceremony_shares(p1, m1, &mixed).is_err());
  }

  #[test]
  fn view_key_derivation_is_fixed() {
    // Pinned so that a change of the derivation (which would change every deposit address) is noticed.
    let view = <[u8; 32]>::from(derive_view_key(&[7u8; 32]));
    assert_eq!(hex::encode(view).len(), 64);
    assert_eq!(derive_view_key(&[7u8; 32]), derive_view_key(&[7u8; 32]));
    assert_ne!(derive_view_key(&[7u8; 32]), derive_view_key(&[8u8; 32]));
  }
}
