// SPDX-License-Identifier: GPL-3.0-or-later
//! The threshold signing rounds (FROSTLASS: FROST producing Monero CLSAG signatures), for 1-of-1 as
//! well as t-of-n. The same code path serves both; with one signer the "set of signers" is this signer
//! alone and no message is exchanged.
//!
//!   commit    build the transaction from the proposal, create a signing machine, hand out its
//!             preprocess (nonce commitments and key-image shares);
//!   share     with the preprocesses of all signers of the attempt, produce this signer's signature share;
//!   complete  (proposer) produce the own share, combine all shares into the transaction, verify, store
//!             and broadcast it.
//!
//! Nonce safety. The secret nonces of an attempt live only inside the signing machine in this process's
//! memory. They are never serialised: `monero-wallet`'s transaction machine has no cache or export, and
//! this file writes nothing of a session to disk. A restart therefore destroys every open attempt, and a
//! later `share` for it is refused ("no-session"). A machine is taken out of the session table before it
//! is used, and `sign` consumes it, so one set of nonces can produce at most one signature share, for the
//! one transaction the machine was created for. The proposal sent along with `share` is rebuilt and must
//! have the id the session was created with. A new attempt, for the same proposal or another, always
//! starts with new nonces from the operating system's random generator.
//!
//! Reservation. Before a signature share leaves this daemon, the proposal id and its inputs are written
//! to disk. From then on this daemon takes part only in that proposal for those inputs (any number of
//! attempts: every transaction they can produce spends the same key images, so at most one can ever be
//! mined). An operator can lift a reservation (`transfer/release`).

use std::{
  collections::{HashMap, HashSet},
  time::Instant,
};

use frost::sign::{PreprocessMachine as _, SignMachine as _, SignatureMachine as _, Writable as _};
use monero_wallet::{
  interface::prelude::*,
  send::{Eventuality, TransactionSignMachine},
  transaction::{Input, Pruned, Transaction},
};
use rand_core::OsRng;
use sha2::{Digest as _, Sha256};

use crate::{
  error::{bad, internal, refused, Result},
  keys::participant,
  store::{SignedRec, TxRec},
  tx::{Built, ChainView, Mode, Proposal},
  vault::Vault,
};

pub const MAX_SESSIONS: usize = 32;

pub struct Session {
  proposal_id: String,
  machine: TransactionSignMachine,
  created: Instant,
}

#[derive(Default)]
pub struct Sessions {
  /// Keyed by the SHA-256 of the preprocess this daemon handed out for the session.
  map: HashMap<String, Session>,
}

impl Sessions {
  pub fn len(&self) -> usize {
    self.map.len()
  }

  fn insert(&mut self, key: String, session: Session) {
    // A bounded table: the oldest attempt is dropped, and with it its nonces.
    while self.map.len() >= MAX_SESSIONS {
      let Some(oldest) = self.map.iter().min_by_key(|(_, s)| s.created).map(|(k, _)| k.clone()) else {
        break;
      };
      self.map.remove(&oldest);
    }
    self.map.insert(key, session);
  }

  /// Ends an attempt without signing. Its nonces are gone for good.
  pub fn abort(&mut self, commitment_hex: &str) -> bool {
    self.map.remove(&session_key(commitment_hex)).is_some()
  }
}

fn session_key(commitment_hex: &str) -> String {
  hex::encode(Sha256::digest(commitment_hex.to_ascii_lowercase().as_bytes()))
}

pub struct Completed {
  pub txid: String,
  pub tx: String,
  pub key_images: Vec<String>,
  pub published: bool,
  pub publish_error: Option<String>,
}

type Commitments = HashMap<u16, String>;

impl Vault {
  /// Round 1. Returns this signer's preprocess for the proposal.
  pub fn sign_commit(&mut self, proposal: &Proposal, chain: &ChainView<'_>) -> Result<String> {
    let built = self.rebuild(proposal, Mode::Sign, chain)?;
    let keys = self.keys()?;
    let machine = built
      .signable
      .multisig(keys.threshold_keys.clone())
      .map_err(|e| refused("build", format!("no signing machine for this transaction: {e}")))?;
    let (machine, preprocess) = machine.preprocess(&mut OsRng);
    let commitment = hex::encode(preprocess.serialize());
    self.sessions.insert(
      session_key(&commitment),
      Session {
        proposal_id: built.description.proposal_id,
        machine,
        created: Instant::now(),
      },
    );
    Ok(commitment)
  }

  /// Takes the session of this signer's own commitment out of the table and checks the signer set.
  fn take_session(&mut self, built: &Built, commitments: &Commitments) -> Result<TransactionSignMachine> {
    let keys = self.keys()?;
    let (index, threshold, total) = (keys.index, keys.threshold, keys.total);
    let own = commitments
      .get(&index)
      .ok_or_else(|| bad("this signer's own commitment is not in the set"))?;
    // Removed first: whatever happens below, these nonces are never used again.
    let session = self.sessions.map.remove(&session_key(own)).ok_or_else(|| {
      refused(
        "no-session",
        "no open signing attempt for this commitment (it was used already, or the daemon restarted); start a new attempt",
      )
    })?;
    if session.proposal_id != built.description.proposal_id {
      return Err(refused(
        "other-proposal",
        "the commitment belongs to a different proposal",
      ));
    }
    if commitments.len() < usize::from(threshold) {
      return Err(refused(
        "signers",
        format!("{} signers committed, the threshold is {threshold}", commitments.len()),
      ));
    }
    if commitments.keys().any(|i| *i == 0 || *i > total) {
      return Err(refused(
        "signers",
        "a commitment names a participant that does not exist",
      ));
    }
    Ok(session.machine)
  }

  /// Writes the reservation of the proposal's inputs. Must be on disk before a share is produced.
  fn reserve(&mut self, built: &Built) -> Result<()> {
    let id = built.description.proposal_id.clone();
    let state = self.state_mut()?;
    if !state.signed.iter().any(|r| r.proposal_id == id) {
      state.signed.push(SignedRec {
        proposal_id: id,
        inputs: built.inputs.clone(),
      });
      self.save()?;
    }
    Ok(())
  }

  /// Lifts a reservation. For operators: only when it is certain that no transaction of the proposal
  /// can still be completed.
  pub fn release(&mut self, proposal_id: &str) -> Result<bool> {
    let state = self.state_mut()?;
    let before = state.signed.len();
    state.signed.retain(|r| r.proposal_id != proposal_id);
    let removed = state.signed.len() != before;
    if removed {
      self.save()?;
    }
    Ok(removed)
  }

  #[allow(clippy::type_complexity)]
  fn sign_with(
    &mut self,
    proposal: &Proposal,
    commitments: &Commitments,
    chain: &ChainView<'_>,
  ) -> Result<(
    Built,
    <TransactionSignMachine as frost::sign::SignMachine<Transaction>>::SignatureMachine,
    String,
  )> {
    let built = self.rebuild(proposal, Mode::Sign, chain)?;
    let machine = self.take_session(&built, commitments)?;
    let own = self.keys()?.index;
    let mut others = HashMap::new();
    for (index, text) in commitments {
      if *index == own {
        continue;
      }
      let bytes = hex::decode(text).map_err(|_| bad("a commitment is not hex"))?;
      let mut reader = bytes.as_slice();
      let preprocess = machine.read_preprocess(&mut reader).map_err(|_| {
        refused(
          "commitment",
          format!("the commitment of participant {index} is malformed"),
        )
      })?;
      if !reader.is_empty() {
        return Err(refused(
          "commitment",
          format!("the commitment of participant {index} has trailing bytes"),
        ));
      }
      others.insert(participant(*index)?, preprocess);
    }
    self.reserve(&built)?;
    let (signature_machine, share) = machine
      .sign(others, &[])
      .map_err(|e| refused("sign", format!("the signature share could not be made: {e}")))?;
    Ok((built, signature_machine, hex::encode(share.serialize())))
  }

  /// Round 2 (co-signer). Returns this signer's signature share.
  pub fn sign_share(
    &mut self,
    proposal: &Proposal,
    commitments: &Commitments,
    chain: &ChainView<'_>,
  ) -> Result<String> {
    Ok(self.sign_with(proposal, commitments, chain)?.2)
  }

  /// Round 2 and 3 (proposer): own share, combination, verification, storage, broadcast.
  pub async fn sign_complete(
    &mut self,
    proposal: &Proposal,
    commitments: &Commitments,
    shares: &HashMap<u16, String>,
    chain: &ChainView<'_>,
  ) -> Result<Completed> {
    let own = self.keys()?.index;
    let expected: HashSet<u16> = commitments.keys().copied().filter(|i| *i != own).collect();
    let given: HashSet<u16> = shares.keys().copied().collect();
    if expected != given {
      return Err(refused(
        "signers",
        "the signature shares are not from exactly the other signers of this attempt",
      ));
    }
    let (built, machine, _own_share) = self.sign_with(proposal, commitments, chain)?;
    let mut parsed = HashMap::new();
    for (index, text) in shares {
      let bytes = hex::decode(text).map_err(|_| bad("a signature share is not hex"))?;
      let mut reader = bytes.as_slice();
      let share = machine.read_share(&mut reader).map_err(|_| {
        refused(
          "share",
          format!("the signature share of participant {index} is malformed"),
        )
      })?;
      if !reader.is_empty() {
        return Err(refused(
          "share",
          format!("the signature share of participant {index} has trailing bytes"),
        ));
      }
      parsed.insert(participant(*index)?, share);
    }
    // `complete` verifies every CLSAG (and, on failure, each share) before it returns a transaction.
    let tx = machine
      .complete(parsed)
      .map_err(|e| refused("share", format!("the signature could not be completed: {e}")))?;

    // Independent of the library's own verification: the transaction must be the proposal's and must
    // spend exactly the key images this signer has on record for the inputs.
    let key_images: Vec<String> = tx
      .prefix()
      .inputs
      .iter()
      .filter_map(|i| match i {
        Input::ToKey { key_image, .. } => Some(hex::encode(key_image.to_bytes())),
        Input::Gen(_) => None,
      })
      .collect();
    let known: HashSet<&String> = built.key_images.iter().flatten().collect();
    if key_images.len() != built.inputs.len()
      || known.len() != built.inputs.len()
      || key_images.iter().any(|k| !known.contains(k))
    {
      return Err(internal(
        "the signed transaction does not spend the key images on record; it was not broadcast",
      ));
    }
    if !Eventuality::from(built.signable.clone()).matches(&Transaction::<Pruned>::from(tx.clone())) {
      return Err(internal(
        "the signed transaction is not the proposal's transaction; it was not broadcast",
      ));
    }

    let txid = hex::encode(tx.hash());
    let tx_hex = hex::encode(tx.serialize());
    let record = TxRec {
      proposal_id: built.description.proposal_id.clone(),
      txid: txid.clone(),
      tx: tx_hex.clone(),
      proposal: proposal.encode()?,
    };
    let state = self.state_mut()?;
    // A later attempt for the same proposal replaces the earlier transaction: both spend the same key images.
    state.txs.retain(|t| t.proposal_id != record.proposal_id);
    state.txs.push(record);
    self.save()?;

    let publish_error = self.publish(&tx).await.err().map(|e| e.message());
    Ok(Completed {
      txid,
      tx: tx_hex,
      key_images,
      published: publish_error.is_none(),
      publish_error,
    })
  }

  async fn publish(&mut self, tx: &Transaction) -> Result<()> {
    let rpc = self.rpc().await?;
    rpc
      .publish_transaction(tx)
      .await
      .map_err(|e| crate::error::Error::Node(format!("the node did not accept the transaction: {e}")))
  }

  /// Broadcasts a stored transaction again.
  pub async fn republish(&mut self, proposal_id: &str) -> Result<String> {
    let record = self
      .state()?
      .txs
      .iter()
      .find(|t| t.proposal_id == proposal_id)
      .cloned()
      .ok_or_else(|| {
        refused(
          "unknown-proposal",
          "this daemon has no signed transaction for that proposal",
        )
      })?;
    let bytes = hex::decode(&record.tx).map_err(|_| internal("stored transaction is not hex"))?;
    let tx = Transaction::read(&mut bytes.as_slice()).map_err(|_| internal("stored transaction cannot be read"))?;
    self.publish(&tx).await?;
    Ok(record.txid)
  }
}
